// code_patch — S2 typed write: preview/apply ONE edit under a task, anchored to a read_ref version.
// Delegates to write_symbol (journaled atomic write, base_version conflict, dry-run).
// Records an operation (prepared → succeeded/failed/indeterminate). A retry with the same request_id
// reconciles against the intended post-write hash, so a write-then-crash is not blindly re-applied.
import { existsSync, writeFileSync } from 'node:fs'
import {
  makeError, envelope, getTask, updateTaskCas, findOperation, payloadHash, newOperationId,
  traceId, fileHash, operationEvent, ensureTaskVersion, assertTaskWritable, isTerminalLifecycle, taskHeader, unknownTaskError, addWriteBasesToTask, writeBasesForOperation,
  forwardWriteErrorDetail, stateCommitPendingText,
} from '../entry-shared.js'
import { handle as writeSymbolHandle } from '../tool-write-symbol/handler.js'
import { findProtectedSegment, validateFilePath, protectedPathErrorExtra } from '../../error-codes.js'
import { serializeReceipt, opGuarantee } from '../../workflow/receipt.js'

export async function handle(args, context) {
  const workspaceDir = args?.workspace_dir
  if (typeof workspaceDir !== 'string' || !workspaceDir) {
    return makeError('missing_parameter', 'workspace_dir is required', 'Pass the absolute project root path.')
  }
  if (!existsSync(workspaceDir)) {
    return makeError('invalid_input', `workspace_dir not found: ${workspaceDir}`)
  }
  const task_id = args?.task_id
  if (typeof task_id !== 'string' || !task_id) {
    return makeError('missing_parameter', 'task_id is required', 'Call code_task first to obtain a task_id.')
  }
  const task = getTask(workspaceDir, task_id)
  if (!task) {
    return unknownTaskError(workspaceDir, task_id)
  }
  if (task.workspace_dir !== workspaceDir) {
    return makeError('task_workspace_mismatch', `task ${task_id} belongs to workspace_dir ${task.workspace_dir}, not ${workspaceDir}`, 'Retry with top-level workspace_dir="' + task.workspace_dir + '" — that is the workspace this task_id belongs to (searched: "' + workspaceDir + '").')
  }
  const ver = ensureTaskVersion(task)
  if (!ver.ok) {
    return makeError('task_version_unsupported', `task ${task_id} ${ver.message}`, 'Upgrade the server or start a new task with code_task.')
  }
  // §7.6-3：CAS 前置校验（显式锚定 revision 时不接受漂移）
  if (args?.expected_state_revision != null && args.expected_state_revision !== task.revision) {
    return makeError('revision_conflict', `expected_state_revision=${args.expected_state_revision}, current=${task.revision}`, 'Re-read code_status and retry with the current revision.')
  }

  // 目标锚点：read_ref 供 locator+base_version（不让模型拼哈希，N02）；也允许显式 locator/base_version
  const read_ref = args?.read_ref
  let material = null
  if (typeof read_ref === 'string' && read_ref) {
    material = [...(task.materials || []), ...(task.write_bases || [])].find(m => m.read_ref === read_ref) || null
    if (!material) {
      return makeError('read_ref_not_found', `Unknown read_ref: ${read_ref}`, 'Use a read_ref from code_read, or a wbase_* from a successful write.')
    }
  }
  let locator = (args?.locator && typeof args.locator === 'object') ? { ...args.locator } : null
  if (!locator && material) locator = { ...material.locator }
  if (locator && !locator.file_path && material?.canonical_path) locator.file_path = material.canonical_path
  if (!locator || !locator.file_path) {
    return makeError('missing_parameter', 'read_ref or locator.file_path is required', 'code_read a symbol or the FILE first, then pass read_ref. Apply shape: {workspace_dir, task_id, read_ref: "read_1", patch: {old_string: "...", new_string: "..."}}')
  }

  const edit_mode = args?.edit_mode || (args?.patch ? 'patch' : 'replace_symbol')
  if (!['patch', 'replace_symbol'].includes(edit_mode)) {
    return makeError('invalid_input', `edit_mode must be patch or replace_symbol (got ${edit_mode})`)
  }
  const dry_run = args?.dry_run !== false // 默认预览（显式 dry_run:false 才落盘）
  // WP08R-3 A3：批量劝导——同 task 同文件已成功的逐处 code_patch 计数（rb1 实拍 53 次逐处化）
  const priorPatchOps = (task.operations || []).filter(o => o.kind === 'patch' && o.file === locator.file_path && o.state === 'succeeded').length
  const batchNudge = priorPatchOps >= 2
    ? 'STOP single-edit mode: this is code_patch #' + (priorPatchOps + 1) + ' on ' + locator.file_path + ' in this task. Read the FILE once (if not already), then submit ALL remaining edits in ONE code_batch (dry_run first, then reuse the same writes with dry_run:false). One code_batch replaces any number of code_patch calls.'
    : priorPatchOps === 1
      ? 'Note: this is the 2nd code_patch on ' + locator.file_path + ' in this task. If more edits are coming, read the FILE once and submit them ALL in ONE code_batch instead of one-by-one (writes: [{read_ref, patch: {old_string, new_string}}, ...]).'
      : null
  const writeArgs = {
    workspace_dir: workspaceDir, locator, edit_mode,
    patch: args?.patch, content: args?.content, boundary: args?.boundary, safety: args?.safety,
    create: args?.create === true,
    ...(args?.preserve_decorators === false ? { preserve_decorators: false } : {}),
    ...(args?.allow_unsafe_no_base === true ? { allow_unsafe_no_base: true } : {}),
    ...(args?.allow_protected_path === true ? { allow_protected_path: true } : {}),
  }

  const payload_hash = payloadHash({
    task_id, file: locator.file_path, edit_mode,
    patch: args?.patch || null, content: args?.content ?? null, boundary: args?.boundary || null,
    ...(args?.create === true ? { create: true } : {}),
  })

  // 去重先于 CAS（§7.6）：同 request_id 同载荷 → 幂等；不同载荷 → 拒绝
  let op = findOperation(task, args?.request_id)
  if (op) {
    if (op.payload_hash !== payload_hash) {
      return makeError('request_conflict', `request_id ${args.request_id} was used with a different payload`, 'Use a fresh request_id for a different edit.')
    }
    if (op.state === 'succeeded') {
      // P3 补齐（0.5.18）：重放也带回首次登记的 wbase_*（不新建、不推 revision）
      const dedupRefs = writeBasesForOperation(task, op.operation_id)
      return envelope({
        task: { task_id: task.task_id, revision: task.revision, route: task.route, node: task.node, lifecycle: task.lifecycle },
        observation: {
          summary: `Deduplicated: edit already applied (${op.operation_id}).`,
          deduplicated: true, effect: 'workspace_write', result_kind: task.result_kind || 'partial',
          target: { canonical_path: op.file, result_file_hash: op.result_file_hash },
          operation: op,
          ...(Object.keys(dedupRefs).length ? { write_read_refs: dedupRefs } : {}),
        },
        allowed_actions: ['code_read', 'code_patch', 'code_status'],
        extra: { request_id: args.request_id, result_kind: task.result_kind || 'partial' },
      })
    }
  }

  // LH-001：终态守卫——cancelled 任务拒绝新副作用操作（上面的 succeeded dedup 复读已放行）
  // trial2：只读预览（dry_run）与 code_check 预览同口径放行——不落盘、不记操作；
  // 落盘仍由 guard 拒绝，预览回执 next_action=null，不教调用方往终态任务 apply。
  const guard = assertTaskWritable(task)
  const terminalPreview = dry_run && isTerminalLifecycle(task.lifecycle) && task.lifecycle !== 'cancelled'
  if (guard && !terminalPreview) return guard

  const base_version = op?.base_version
    || (material ? { file: material.file_version, symbol: material.symbol_version || null } : null)
    || args?.base_version
    || null

  // ── 预览：不落盘、不记操作 ──
  if (dry_run) {
    const r = await writeSymbolHandle({ ...writeArgs, base_version, dry_run: true }, context)
    if (r?.error) return { ...mapWriteError(r, null, { workspace_dir: workspaceDir, task_id }), ...(batchNudge ? { batch_hint: batchNudge } : {}) }
    const v = r.validation || null
    const vHardFail = !!v && (v.syntax?.status === 'fail' || v.bracket?.status === 'fail')
    const vSkip = !!v && v.syntax?.status === 'skip'
    // P-A（2026-10-30 自用试用）："无 diff" 不得报成 "Preview OK"。
    // old_string 匹配 0 次、但 new_string 已在文件里时，write-runtime 返回
    // status='already_applied'（正确的幂等去重）但不带 diff。旧实现只看 vHardFail，
    // 于是 diff=null 被当成 OK，还教调用方 dry_run:false 去 apply 一个什么都不改的补丁——
    // 对调用方而言这是一次完全无效的编辑，却拿到了 OK。
    const alreadyApplied = r?.status === 'already_applied'
    const noDiff = !r.diff
    const isCreate = args?.create === true
    const noBasePreview = !base_version && !isCreate
    return envelope({
      task: taskHeader(task),
      observation: {
        summary: vHardFail
          ? `Preview has validation errors for ${locator.file_path} (edit_mode=${isCreate ? 'create' : edit_mode}); apply will be blocked unless safety.block_on_validation_error=false. No file changed.`
          : alreadyApplied
            ? `Nothing to change for ${locator.file_path}: old_string was not found but the new content is already present (already applied). No file changed.`
            : noDiff
              ? `Preview produced no diff for ${locator.file_path} (edit_mode=${isCreate ? 'create' : edit_mode}) — the edit would change nothing. No file changed.`
              : `Preview OK for ${locator.file_path} (edit_mode=${isCreate ? 'create' : edit_mode})${vSkip ? ' [syntax unverified: skip]' : ''}. No file changed.`,
        effect: 'preview', dry_run: true,
        target: { canonical_path: locator.file_path, locator, read_ref: read_ref || null },
        new_version: r.new_version || null,
        diff: r.diff || null, validation: v,
        ...(r.warning ? { warning: r.warning } : {}),
        ...(alreadyApplied ? { already_applied: true } : {}),
        ...(noDiff && !alreadyApplied && !vHardFail ? { no_effect: true } : {}),
        ...((vHardFail || noBasePreview) ? { warning: [vHardFail ? 'syntax/bracket validation failed — apply will be blocked unless safety.block_on_validation_error=false' : null, noBasePreview ? 'no base_version: applying requires a read_ref for this file — code_read the file, then re-issue with the read_ref it returns.' : null].filter(Boolean).join(' ') } : {}),
        ...(noBasePreview ? { preview_without_base: true } : {}),
        ...(terminalPreview ? { terminal_preview: true } : {}),
      },
      allowed_actions: ['code_patch', 'code_read', 'code_status'],
      extra: {
        request_id: args?.request_id,
        ...(batchNudge ? { batch_hint: batchNudge } : {}),
        next_action: terminalPreview ? null : noBasePreview
          ? { tool: 'code_read', args: { workspace_dir: workspaceDir, task_id, locator: { file_path: locator.file_path } }, note: (alreadyApplied || noDiff ? 'Nothing to apply — but a file-level read is still missing if you intend a different edit. ' : 'Preview OK (no file changed) but no base_version is available: ') + 'Read the FILE first, then re-issue code_patch with that read_ref and dry_run:false to apply.' }
          : (alreadyApplied || noDiff)
            ? null
            : (() => {
            // 协议压缩（2026-10-12 狗粮）：大载荷不回显（对齐 code_batch WP08R-2 阈值 2KB）——调用方手里就有原载荷，
            // 回显纯重复；超限改「复用指示」防截断误导。
            const echoBytes = Buffer.byteLength(JSON.stringify({ patch: args?.patch ?? null, content: args?.content ?? null }), 'utf8')
            const echoPayload = echoBytes <= 2048
            return {
              tool: 'code_patch',
              args: {
                workspace_dir: workspaceDir,
                task_id,
                ...(read_ref ? { read_ref } : { locator }),
                ...(isCreate ? {} : { edit_mode }),
                ...(echoPayload && args?.patch ? { patch: args.patch } : {}),
                ...(echoPayload && args?.content !== undefined ? { content: args.content } : {}),
                ...(args?.boundary ? { boundary: args.boundary } : {}),
                ...(args?.create === true ? { create: true } : {}),
                ...(args?.preserve_decorators === false ? { preserve_decorators: false } : {}),
                ...(args?.allow_unsafe_no_base === true ? { allow_unsafe_no_base: true } : {}),
                ...(args?.allow_protected_path === true ? { allow_protected_path: true } : {}),
                ...(args?.safety ? { safety: args.safety } : {}),
                dry_run: false,
                ...(args?.request_id ? { request_id: args.request_id } : {}),
              },
              note: vHardFail
                ? 'Not executable yet: fix the validation errors and preview again.'
                : (echoPayload
                  ? 'Preview only (no file changed). Call code_patch with these args to apply; the edit payload is already included.'
                  : 'Preview only (no file changed). Payload ' + echoBytes + 'B too large to echo — reuse the exact patch/content from your previous call, with dry_run:false.'),
            }
          })(),
        next_step: terminalPreview
          ? 'Task is terminal: read-only preview only (nothing applied or recorded); applying it here would be rejected with task_terminal — start a new code_task for the change.'
          : noBasePreview
          ? 'Preview only (no file changed; no base_version). Read the FILE first with code_read, then re-issue code_patch with that read_ref and dry_run:false to apply.'
          : alreadyApplied
            ? 'Already applied: the new content is already in the file, so there is nothing to do. If you expected a change, re-read the file — your old_string may be stale.'
            : noDiff
              ? 'Nothing to apply: this edit would produce no change. Check that old_string matches the current file content.'
              : 'Preview only. To apply, call code_patch with next_action.args (dry_run=false); large payloads are reused from your previous call, not echoed.',
      },
    })
  }

  // ── 恢复：对已存在的 prepared/failed/indeterminate 操作做核对，不盲目重放（W1/W3）──
  if (op) {
    const rec = reconcileOperation(workspaceDir, task_id, task.revision, op, task.route, task.lifecycle)
    if (rec) return rec
    // 否则（prepared/failed 且文件仍为写前状态）落到下方重试
  }

  // 复验 P3#7：locator-only 应用不得绕过版本门——带 request_id 时 pv 预览(dry_run)先行会把 AMBIGUOUS
  // 等匹配错误顶在 NO_BASE 前面。无 base 的 apply 在预检之前按 NO_BASE 拒（与 write-runtime 闸门同口径，
  // allow_unsafe_no_base / create 除外，预览路径不受影响）。
  if (!dry_run && !base_version && args?.allow_unsafe_no_base !== true && args?.create !== true) {
    // 0.7.4 复验 P2：受保护且不可读的目标（.env/.pem/.key/node_modules 等，模板除外）走 code_read 是死路
    //（读入口硬拦、拿不到 read_ref）——指引直接给双 opt-out 的组合；硬保护段（.git/.malong）先说路径真相。
    const seg = findProtectedSegment(locator.file_path)
    if (seg && !seg.template) {
      if (!seg.confirmable) {
        const pc = validateFilePath(locator.file_path, undefined, { allowProtectedPath: args?.allow_protected_path === true })
        return mapWriteError({ error: { code: 'PATH_BLOCKED', ...(pc.detail ? { message: pc.detail } : {}), ...protectedPathErrorExtra(pc) } }, null, { workspace_dir: workspaceDir, task_id })
      }
      const retryArgs = { workspace_dir: workspaceDir, task_id, locator: { file_path: locator.file_path }, edit_mode, allow_protected_path: true, allow_unsafe_no_base: true, dry_run: false }
      if (args?.patch) retryArgs.patch = args.patch
      if (args?.content !== undefined) retryArgs.content = args.content
      return mapWriteError({
        error: {
          code: 'VERSION_CONFLICT',
          conflict_type: 'NO_BASE',
          message: 'base_version is required to apply, but this file is under a protected segment and is not readable (code_read will be refused), so no read_ref can be obtained for it.',
          suggestion: 'Retry the same write with BOTH allow_protected_path=true and allow_unsafe_no_base=true (the file stays unreadable; the write is confirmed explicitly).',
          next_action: { tool: 'code_patch', args: retryArgs, note: 'Protected + unreadable: no read_ref exists; both confirmations are required. request_id omitted on purpose (fresh attempt).' },
        },
      }, null, { workspace_dir: workspaceDir, task_id })
    }
    return mapWriteError({ error: { code: 'VERSION_CONFLICT', conflict_type: 'NO_BASE', message: 'base_version is required to apply: supply a read_ref from a prior read (code_read) of this file (or allow_unsafe_no_base=true to opt out explicitly).', suggestion: 'Read the file first (code_read returns a read_ref), then retry the same write with that read_ref.', next_action: { tool: 'code_read', args: { workspace_dir: workspaceDir, task_id, locator: { file_path: locator.file_path } } } } }, null, { workspace_dir: workspaceDir, task_id })
  }

  // ── 应用 ──
  let currentRev = task.revision
  if (args?.request_id && !op) {
    // 16-A 测试闸门（仅 env）：把预校验冻结在并发写者提交之前，确定性复现「任务快照早于双胞胎提交」窗口。
    // 到达闸门先落 .reached 信号，再等闸门文件（≤10s）；未设 env 零开销。
    if (process.env.MALONG_TEST_PREVALIDATE_GATE) {
      const gate = process.env.MALONG_TEST_PREVALIDATE_GATE
      try { writeFileSync(gate + '.reached', '') } catch {}
      const deadline = Date.now() + 10000
      while (!existsSync(gate) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25))
    }
    // 先 dry_run 求 intended 哈希（预校验 + 崩溃后识别“已写”），不落盘
    const pv = await writeSymbolHandle({ ...writeArgs, base_version, dry_run: true }, context)
    if (pv?.error) {
      // 15-D/16-A（专家复验 §4）：并发输家可能在这里首次看到「文件已变」——同请求必须归因，
      // 不能误报 FILE_CHANGED 引导换 read_ref。
      if (writeErrorCode(pv) === 'VERSION_CONFLICT') {
        const rec = sameRequestEnvelope(workspaceDir, task_id, task, {
          request_id: args.request_id, payload_hash, ownOp: op || null, expectedRev: task.revision,
        })
        if (rec) return rec
      }
      return { ...mapWriteError(pv, null, { workspace_dir: workspaceDir, task_id }), ...(batchNudge ? { batch_hint: batchNudge } : {}) }
    }
    const prepared = {
      operation_id: newOperationId(),
      request_id: args.request_id,
      payload_hash, state: 'prepared', kind: 'patch',
      file: locator.file_path, read_ref: read_ref || null, base_version,
      pre_file_hash: fileHash(workspaceDir, locator.file_path),
      intended_file_hash: pv.new_version?.file?.hash || null,
      created: new Date().toISOString(),
    }
    const cas = updateTaskCas(workspaceDir, task_id, task.revision, (t) => operationEvent(t, prepared, { node: 'edit' }))
    if (!cas.ok) {
      return makeError(
        cas.code === 'REVISION_CONFLICT' ? 'revision_conflict' : 'task_not_found',
        cas.code === 'REVISION_CONFLICT'
          ? `task revision changed: expected=${task.revision}, current=${cas.current}`
          : `Unknown task_id: ${task_id}`,
      )
    }
    currentRev = cas.task.revision
    op = prepared
  }

  const r = await writeSymbolHandle({ ...writeArgs, base_version, dry_run: false }, context)

  const now = new Date().toISOString()
  if (r?.error) {
    // 15-D（专家 621f6f8 §4.4）：同请求并发收口——锁内版本不符时先按「同 request_id / 同意图」核对，
    // 不把同请求成功造成的内容变化误指为「外部变化」引导换 read_ref：
    // 双胞胎已完成 → 同身份 dedup；文件已是本请求意图态 → intended 核对收口；双胞胎在途 → 原样重试口径。
    if (op?.request_id && writeErrorCode(r) === 'VERSION_CONFLICT') {
      const rec = sameRequestEnvelope(workspaceDir, task_id, task, {
        request_id: op.request_id, payload_hash: op.payload_hash, ownOp: op, expectedRev: currentRev,
      })
      if (rec) return rec
    }
    // WP04：READBACK_MISMATCH = 文件已写但内容不可信 → indeterminate（非 failed）；重试同 request_id 按 intended hash reconcile 终态收口
    if (op) finalizeOperation(workspaceDir, task_id, currentRev, op, { state: writeErrorCode(r) === 'READBACK_MISMATCH' ? 'indeterminate' : 'failed', error_code: writeErrorCode(r), updated: now })
    return { ...mapWriteError(r, op, { workspace_dir: workspaceDir, task_id }), ...(batchNudge ? { batch_hint: batchNudge } : {}) }
  }

  // 14-C AC27 受控故障注入（仅测试 env；故障注入只在临时隔离工作区）：
  // 真实文件已写、成功事件（finalOp）未落盘时终止进程——验证重启同 request_id 的核对恢复
  if (process.env.MALONG_TEST_KILL_AFTER_WRITE === '1') process.kill(process.pid, 'SIGKILL')

  const finalOp = {
    ...(op || { operation_id: newOperationId(), request_id: null, payload_hash, kind: 'patch', file: locator.file_path, read_ref: read_ref || null, base_version, created: now }),
    state: 'succeeded', updated: now,
    // F41（真机走查）：无 request_id 的 modify 也要有 pre/intended；否则回执 hashes 双 null，
    // 与 batch modify（pre=base、intended=result）不一致。create 的 pre 仍为 null。
    pre_file_hash: op?.pre_file_hash ?? (base_version?.file?.hash || null),
    intended_file_hash: op?.intended_file_hash ?? (r.new_version?.file?.hash || null),
    result_file_hash: r.new_version?.file?.hash || null,
    result_kind: 'partial',
    txn_id: r.txn_id || null,
    ...(r.status === 'already_applied' ? { already_applied: true } : {}),
  }
  let writeBases = {}
  const cas2 = updateTaskCas(workspaceDir, task_id, currentRev, (t) => {
    writeBases = addWriteBasesToTask(t, workspaceDir,
      [{ file: locator.file_path, hash: r.new_version?.file?.hash }],
      { operation_id: finalOp.operation_id })
    // 写基准必须在同一事件里落盘；只写快照会在快照丢失时带走恢复资产。
    return operationEvent(t, finalOp, { node: 'edit', result_kind: 'partial', write_bases: t.write_bases })
  })
  if (!cas2.ok) {
    // 文件已写但任务状态提交竞态：保留 succeeded 语义，重试同 request_id 可终态收口
    return envelope({
      task: taskHeader({ ...task, revision: currentRev, node: 'edit' }),
      observation: {
        summary: stateCommitPendingText('code_patch', `Edit applied to ${locator.file_path}`, cas2.code, args.request_id).summary,
        effect: 'workspace_write', committed: false, result_kind: 'partial',
        target: { canonical_path: locator.file_path }, diff: r.diff || null, operation: finalOp,
        ...(r.warning ? { warning: r.warning } : {}),
        receipt: serializeReceipt({
          kind: 'patch', operation_id: finalOp.operation_id, request_id: args.request_id || null,
          ...opGuarantee('patch', args.create === true),
          files: [{ file: locator.file_path, status: 'written', pre_file_hash: finalOp.pre_file_hash || null, intended_file_hash: finalOp.intended_file_hash || null, result_file_hash: finalOp.result_file_hash || null }],
          committed: false, result_kind: 'partial', index_sync: r.reindex || null, undo: r.undo || null,
          readback_status: r.readback_verified === true ? 'passed' : 'failed',
          readback_verified: r.readback_verified === true,
        }),
      },
      allowed_actions: ['code_patch', 'code_read', 'code_status'],
      extra: { request_id: args.request_id, result_kind: 'partial', warning: 'state_commit_pending' },
    })
  }

  // P3（0.5.17）：write_bases 已在记录成功操作的同一 CAS 里登记（不额外推 revision）
  return envelope({
    task: taskHeader(cas2.task),
    observation: {
      summary: `Applied edit to ${locator.file_path} (${r.status === 'already_applied' ? 'already present' : 'written'}). result_kind=partial (no checks run).`,
      effect: 'workspace_write', committed: true, result_kind: 'partial',
      target: { canonical_path: locator.file_path, locator, read_ref: read_ref || null, file_version: r.new_version?.file || null },
      diff: r.diff || null, validation: r.validation || null, reindex: r.reindex || null,
      ...(r.warning ? { warning: r.warning } : {}),
      operation: finalOp,
      ...(Object.keys(writeBases).length ? { write_read_refs: writeBases } : {}),
      receipt: serializeReceipt({
        kind: 'patch', operation_id: finalOp.operation_id, request_id: args?.request_id || null,
        ...opGuarantee('patch', args?.create === true),
        files: [{ file: locator.file_path, status: r.status === 'already_applied' ? 'already_applied' : 'written', pre_file_hash: finalOp.pre_file_hash || null, intended_file_hash: finalOp.intended_file_hash || null, result_file_hash: finalOp.result_file_hash || null }],
        committed: true, result_kind: 'partial', index_sync: r.reindex || null, undo: r.undo || null,
        // R16k：readback 已经是真事实（不一致早就返回 READBACK_MISMATCH），
        // 但只写 'enforced'（策略口号）上层读不出「验过了」。补上可判读的布尔。
        readback_status: r.readback_verified === true ? 'passed' : 'failed',
        readback_verified: r.readback_verified === true,
        readback: 'enforced',
      }),
    },
    // R22-F18b（重启后真机复验）：next_action 指向 code_check，allowed_actions 却不含它——
    // 两处建议面自相矛盾。allowed_actions 是建议不是权限，必须包含自己推荐的动作。
    allowed_actions: ['code_read', 'code_patch', 'code_check', 'code_status'],
    extra: {
      request_id: args?.request_id, result_kind: 'partial', undo: r.undo || null,
      ...(batchNudge ? { batch_hint: batchNudge } : {}),
      // 13-C（专家 c2a83e4 P3-a）：应用成功补结构化检查边（旧只有文字建议，需再查 status 才出现）
      // R22-F18：per-write 的检查建议不得说成前置条件——实测两次检查间平均连写 29.4 次，
      // 采纳率 A 池 0% / B 池 5%。结构化边保留（照做仍可成），但标明可选与真实时机。
      next_action: { tool: 'code_check', args: { workspace_dir: workspaceDir, task_id, checks: ['test'], run: true }, optional: true, note: 'Edit applied (result_kind=partial). Validation is optional here — keep going with write_read_refs if you have more edits; run code_check (run=true) once at the end (it runs the repo test command; can be slow in large repos).' },
      // R22-F18b：文本面与结构化面同序——先给下一步编辑，再提「完成时验一次」（旧实现开头就劝跑 59s 检查）。
      next_step: (batchNudge && priorPatchOps >= 2) ? 'STOP single-edit mode — put ALL remaining edits in ONE code_batch (read FILE once → dry_run → reuse writes with dry_run:false). For the current edit: re-read or run code_check to confirm.' : 'Reuse write_read_refs (wbase_*) as the base for your next edit — no re-read needed; run code_check once when the task is done.',
    },
  })
}

// 重试核对：intended 命中 → 判为已写并收口；文件被外部改成第三种态 → indeterminate（拒绝盲目重放）
// 15-D/16-A（专家 621f6f8 §4.4 + 复验 §4）：同请求并发归因共用出口——双胞胎已完成 → 同身份 dedup；
// 自身 op 意图态命中 → 核对收口；双胞胎在途 → 原样重试口径。无同请求证据 → null（走通用错误映射）。
function sameRequestEnvelope(workspaceDir, task_id, task, { request_id, payload_hash, ownOp = null, expectedRev }) {
  const fresh = getTask(workspaceDir, task_id)
  const twins = ((fresh?.operations) || []).filter(o => o.request_id === request_id && o.payload_hash === payload_hash && (!ownOp || o.operation_id !== ownOp.operation_id))
  const twinDone = twins.find(o => o.state === 'succeeded')
  const now = new Date().toISOString()
  if (twinDone) {
    if (ownOp) finalizeOperation(workspaceDir, task_id, fresh?.revision ?? expectedRev, ownOp, { state: 'failed', error_code: 'superseded_same_request', updated: now })
    return envelope({
      task: taskHeader(fresh || task),
      observation: {
        summary: 'Deduplicated: the identical request was already applied by a concurrent process (' + twinDone.operation_id + ').',
        deduplicated: true, effect: 'workspace_write', committed: true, result_kind: fresh?.result_kind || 'partial',
        target: { canonical_path: twinDone.file, result_file_hash: twinDone.result_file_hash },
        operation: twinDone,
      },
      allowed_actions: ['code_read', 'code_patch', 'code_status'],
      extra: { request_id, result_kind: fresh?.result_kind || 'partial' },
    })
  }
  if (ownOp) {
    const cur = fileHash(workspaceDir, ownOp.file)
    if (ownOp.intended_file_hash && cur === ownOp.intended_file_hash) {
      const rec = reconcileOperation(workspaceDir, task_id, expectedRev, ownOp, task.route, task.lifecycle)
      if (rec) return rec
    }
  }
  const twinFlight = twins.find(o => ['prepared', 'running'].includes(o.state))
  if (twinFlight) {
    if (ownOp) finalizeOperation(workspaceDir, task_id, fresh?.revision ?? expectedRev, ownOp, { state: 'failed', error_code: 'superseded_same_request', updated: now })
    return envelope({
      task: taskHeader(fresh || task),
      observation: {
        summary: 'The identical request is in flight in another process (' + twinFlight.operation_id + '); retry the same request_id to settle (do not change read_ref or payload).',
        same_request_in_flight: true, retry_same_request: true, operation_id: twinFlight.operation_id,
      },
      allowed_actions: ['code_control', 'code_patch', 'code_status'],
      extra: { request_id, retry_same_request: true },
    })
  }
  return null
}

export function reconcileOperation(workspaceDir, task_id, expectedRev, op, route, lifecycle = 'active') {
  const cur = fileHash(workspaceDir, op.file)
  if (op.intended_file_hash && cur === op.intended_file_hash) {
    const now = new Date().toISOString()
    const fin = { ...op, state: 'succeeded', updated: now, result_file_hash: cur, result_kind: 'partial' }
    const cas = updateTaskCas(workspaceDir, task_id, expectedRev, (t) => operationEvent(t, fin, { node: 'edit', result_kind: 'partial' }))
    if (!cas.ok) {
      // 第二轮审查：CAS 失败不得宣称 committed——文件已是 intended 态但 op 未收口，如实报待重试
      const txt = stateCommitPendingText('code_patch', 'recovered write detected', cas.code, op.request_id)
      return makeError('state_commit_pending', txt.message, txt.suggestion)
    }
    const revision = cas.task.revision
    return envelope({
      task: { task_id, revision, route, node: 'edit', lifecycle },
      observation: {
        summary: `Recovered: edit had already been written before the interruption (${op.operation_id}); finalized without re-applying.`,
        deduplicated: true, recovered: true, effect: 'workspace_write', committed: true, result_kind: 'partial',
        target: { canonical_path: op.file, result_file_hash: cur }, operation: fin,
      },
      allowed_actions: ['code_read', 'code_patch', 'code_status'],
      extra: { request_id: op.request_id, result_kind: 'partial' },
    })
  }
  if (op.state === 'indeterminate' || (op.pre_file_hash && cur && cur !== op.pre_file_hash)) {
    const now = new Date().toISOString()
    const fin = { ...op, state: 'indeterminate', updated: now, current_file_hash: cur }
    try {
      updateTaskCas(workspaceDir, task_id, expectedRev, (t) => operationEvent(t, fin))
    } catch {}
    return makeError('indeterminate', `operation ${op.operation_id} is indeterminate: file is neither the pre-write nor the intended state (external change or partial write).`, 'Re-read the file with code_read and start a new request_id; do not blind-retry.')
  }
  return null
}

// op 终态收口（failed）；CAS 失败不抛（文件已定，重试可收口）
function finalizeOperation(workspaceDir, task_id, expectedRev, op, patch) {
  try {
    return updateTaskCas(workspaceDir, task_id, expectedRev, (t) => operationEvent(t, { ...op, ...patch }))
  } catch { return null }
}

function writeErrorCode(r) {
  const e = r?.error
  if (e && typeof e === 'object') return e.code || 'write_failed'
  if (typeof e === 'string') return e
  return 'write_failed'
}

// dogfood-050 P3：S2 的读工具是 code_read——底层 write-runtime 文案写死 read_symbol，透出前归一
function toS2ReadTool(text) {
  return typeof text === 'string' ? text.replace(/\bread_symbol\b/g, 'code_read') : text
}

// WP08R-2 G2：错误 next_action 可执行化——params 键归一 args + 补全 workspace_dir/task_id（取出即可直接调用）
function toExecutableNextAction(na, ctx) {
  const tool = na?.tool === 'read_symbol' ? 'code_read' : na?.tool
  const src = (na?.args && typeof na.args === 'object') ? na.args : ((na?.params && typeof na.params === 'object') ? na.params : {})
  const args = { ...src }
  if (ctx?.workspace_dir != null && args.workspace_dir == null) args.workspace_dir = ctx.workspace_dir
  if (ctx?.task_id != null && args.task_id == null) args.task_id = ctx.task_id
  return { tool, args, note: na?.note || ('Re-run ' + tool + ' with these args to fill the failed write precondition.') }
}

function mapWriteError(r, op, ctx) {
  const e = (r?.error && typeof r.error === 'object') ? r.error : {}
  const code = writeErrorCode(r)
  return {
    ok: false,
    error: code,
    code,
    message: toS2ReadTool(e.message || r?.message) || 'write failed',
    // 0.5.29：判据详情随结论一起透出（validation/assembled_excerpt/hint/txn_id）——
    // 旧实现只保留下面几个字段，把 write-runtime 装配好的 validation 丢掉（详见 entry-shared 注释）
    ...forwardWriteErrorDetail(r),
    ...(e.conflict_type ? { conflict_type: e.conflict_type } : {}),
    ...(e.candidates ? { candidates: e.candidates } : {}),
    ...(r?.current_version ? { current_version: r.current_version } : {}),
    ...(e.suggestion || r?.suggestion ? { suggestion: toS2ReadTool(e.suggestion || r.suggestion) } : {}),
    ...(e.next_action ? { next_action: toExecutableNextAction(e.next_action, ctx) } : {}),
    ...(op ? { operation: { operation_id: op.operation_id, state: op.state } } : {}),
    trace_id: traceId(),
  }
}