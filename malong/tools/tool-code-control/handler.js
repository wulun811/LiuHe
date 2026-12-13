// code_control — S2 control surface: a CLOSED set of actions over an existing task.
// Actions: status | resume | complete | cancel | switch_route | expand | reopen | job | cancel_job.
// No arbitrary tool_name / next_state (plan §6.1/§6.6).
// Read-only actions (status/resume/expand) never mutate; complete/cancel/switch_route/reopen go through CAS and emit events.
import { existsSync } from 'node:fs'
import { makeError, envelope, getTask, updateTaskCas, ensureTaskVersion, taskHeader, inflightNote, completionProjection, buildTaskNextAction, indeterminateReview, checkScopeForJob, checkReuseArgs, unknownTaskError, isActiveLifecycle, isTerminalLifecycle, projectWriteBases } from '../entry-shared.js'
import { listJobs, getJob, cancelJob } from '../../workflow/jobs.js'
import { projectEffectiveState } from '../../workflow/effective-state.js'
import { windowed } from '../../workflow/output-budget.js'
import { currentEvidence, writeFilesOf, isWriteOperation, writeScopeUnknown } from '../../workflow/evidence.js'

export const ACTIONS = ['status', 'resume', 'complete', 'cancel', 'switch_route', 'expand', 'reopen', 'job', 'cancel_job']
const ROUTE_ENUM = new Set(['understand', 'change', 'diagnose', 'review', 'maintain', 'document', 'isolate', 'system'])

export async function handle(args) {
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
  const action = args?.action
  if (!ACTIONS.includes(action)) {
    return makeError('invalid_input', `action must be one of ${ACTIONS.join(', ')} (got ${action})`, 'Pick a control action.')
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
  if (args?.expected_state_revision != null && args.expected_state_revision !== task.revision) {
    return makeError('revision_conflict', `expected_state_revision=${args.expected_state_revision}, current=${task.revision}`, 'Re-read code_control status and retry with the current revision.')
  }

  // WP01：有效状态统一取共享投影（status/resume 同一投影；不再各算口径）
  const p = projectEffectiveState(workspaceDir, task)
  switch (action) {
    case 'status': return doStatus(workspaceDir, task, p)
    case 'resume': return doResume(workspaceDir, task, p)
    case 'expand': return doExpand(task, args?.ref)
    case 'complete': return doComplete(workspaceDir, task, p, args)
    case 'cancel': return doCancel(workspaceDir, task, args)
    case 'switch_route': return doSwitchRoute(workspaceDir, task, args)
    case 'reopen': return doReopen(workspaceDir, task, args)
    case 'job': return doJob(workspaceDir, task, args)
    case 'cancel_job': return await doCancelJob(workspaceDir, task, args)
    default: return makeError('invalid_input', `unhandled action: ${action}`)
  }
}

function opSummary(o) {
  return { operation_id: o.operation_id, kind: o.kind, state: o.state, file: o.file || null, request_id: o.request_id || null, result_kind: o.result_kind || null, updated: o.updated || o.created || null }
}
function evSummary(e) {
  return { evidence_id: e.evidence_id, kind: e.kind, result: e.result, operation_id: e.operation_id || null, duration_ms: e.actual?.duration_ms ?? null }
}
const pendingOf = (task) => (task.operations || []).filter(o => ['prepared', 'running', 'indeterminate'].includes(o.state))
const jobSummary = (j) => ({ job_id: j.job_id, kind: j.kind, state: j.state, operation_id: j.operation_id || null, started: j.started || null, finished: j.finished || null, heartbeat: j.heartbeat || null })
const liveJobs = (workspaceDir, task_id) => listJobs(workspaceDir, { task_id, limit: 0 }).filter(j => ['running', 'cancelling'].includes(j.state)).map(jobSummary)

function doStatus(workspaceDir, task, p) {
  const ops = task.operations || []
  const ev = task.evidence || []
  // H06（0.5.14）：不确定操作的核对清单（已停止 ≠ 副作用已核对）
  const effectReview = indeterminateReview(task, { workspaceDir })
  const writeBases = projectWriteBases(task, { workspaceDir, limit: 5 })
  const nextAction = buildTaskNextAction({ workspaceDir, task_id: task.task_id, task, p })
  const opsWin = windowed(ops, 20)
  const evsWin = windowed(ev, 20)
  const opWin = opsWin.items.map(opSummary)
  const evWin = evsWin.items.map(evSummary)
  // 14-B AC03：机械要求满足 → done 合同（与 code_status/read/check 同源；WP01 取共享投影）
  const completion = completionProjection({ workspaceDir, task, p })
  return envelope({
    task: taskHeader(task),
    observation: {
      summary: `Task ${task.task_id} route=${task.route} node=${task.node} lifecycle=${task.lifecycle} result_kind=${task.result_kind || '-'}${p.freshness.result_stale ? ' (result_stale: ' + p.freshness.stale_reason + ')' : ''}. ops=${ops.length} evidence=${ev.length} materials=${(task.materials || []).length}.${effectReview ? ' ' + effectReview.length + ' indeterminate operation(s): effects unconfirmed — see effect_review.' : ''}`,
      goal: task.goal, route: task.route, node: task.node, lifecycle: task.lifecycle,
      ...(task.lifecycle === 'completed' ? {
        closure_outcome: task.completion?.closure_outcome || 'legacy_unknown',
        normally_completed: task.completion?.closure_outcome === 'normal',
        verification: task.completion?.verification || 'unknown',
        unresolved: task.completion?.unresolved || [],
      } : {}),
      result_kind: task.result_kind || null, result_stale: p.freshness.result_stale, task_evidence_stale: p.freshness.result_stale, stale_reason: p.freshness.stale_reason, goal_revision: p.goal_revision, progress: p.progress,
      cancel_reason: task.cancel_reason || null,
      index_scope: task.index_scope || null,
      stale_evidence: p.freshness.stale_evidence,
      counts: { materials: (task.materials || []).length, operations: ops.length, evidence: ev.length },
      ...(effectReview ? { effect_unknown: true, effect_review: effectReview } : {}),
      pending_operations: pendingOf(task).map(opSummary),
      pending_jobs: liveJobs(workspaceDir, task.task_id),
      operations: opWin, operations_truncated: opsWin.truncated, operations_omitted: opsWin.omitted,
      evidence: evWin, evidence_truncated: evsWin.truncated, evidence_omitted: evsWin.omitted,
      write_bases: writeBases.items, write_bases_total: writeBases.total, write_bases_omitted: writeBases.omitted,
      write_bases_note: 'current=true only when the recorded file_version still matches current bytes; false/unknown is not a ready base. No auto-rebase.',
    },
    allowed_actions: ['code_control', 'code_read', 'code_status'],
    extra: {
      next_action: nextAction,
      ...(completion ? { progress: completion.progress, mechanical_requirements_met: completion.mechanical_requirements_met, goal_judgment: completion.goal_judgment } : {}),
      next_step: completion ? completion.note : (nextAction && nextAction.note ? nextAction.note : 'code_control(action=resume) for a self-contained resume brief, or action=expand with a ref (full operation/evidence beyond the window).'),
    },
  })
}

function doResume(workspaceDir, task, p) {
  const ops = task.operations || []
  const ev = task.evidence || []
  const matWin = windowed(task.materials || [], 50)
  const evWin = windowed(ev, 20)
  const lastOp = ops.length ? ops[ops.length - 1] : null
  const allowed = allowedAfter(task, p.freshness.result_stale)
  // 13-B（专家 c2a83e4 P3-c）：失效原因分别说清——goal 变更 ≠ 文件变更（旧文案把换目标误写成 Target changed）
  // 14-A AC31：在途优先——resume 与 status/read 同口径，运行中不得提示「已完成/重新检查」（WP01 取共享投影）
  const flight = p.in_flight // WP01：在途取共享投影（原 inflightOf 独立扫描已收拢）
  const writeBases = projectWriteBases(task, { workspaceDir, limit: 5 })
  // 14-B AC03：机械要求满足（validated 且未陈旧、非 review、无在途）→ done 空动作交还宿主
  const completion = completionProjection({ workspaceDir, task, p })
  const na = buildTaskNextAction({ workspaceDir, task_id: task.task_id, task, p })
  // H06（0.5.14）：不确定操作核对清单（与 status 同源）
  const effectReview = indeterminateReview(task, { workspaceDir })
  // Q4：终态优先。旧实现的 next 分支只处理 cancelled，completed 且 result_kind=validated
  // 会继续说「Selected checks passed」，与 buildTaskNextAction 的「任务已关闭」相矛盾。
  let next
  if (task.lifecycle === 'completed') {
    const outcome = task.completion?.closure_outcome || 'legacy_unknown'
    next = outcome === 'incomplete'
      ? 'Task is closed INCOMPLETE (verification=' + (task.completion?.verification || 'unknown') + ', unresolved=' + ((task.completion?.unresolved || []).join(',') || 'unknown') + '): this is not a pass. Start a new code_task to finish the unmet work.'
      : outcome === 'normal'
        ? 'Task is completed normally; history stays readable. Start a new code_task for new work.'
        : 'Task is closed with closure_outcome=legacy_unknown (no normal-close record): history is readable, but this is NOT proof of a normal completion. Start a new code_task for new work.'
  } else if (task.lifecycle === 'cancelled') {
    next = 'Task is cancelled (terminal): code_control(action=reopen) to continue this task, or start a new code_task.'
  } else if (isTerminalLifecycle(task.lifecycle)) {
    next = 'Task is terminal (' + task.lifecycle + '); history stays readable. Start a new code_task for new work.'
  } else if (!isActiveLifecycle(task.lifecycle)) {
    next = 'Task lifecycle is ' + (task.lifecycle ?? 'missing') + ' (not active, not a known terminal state): re-read code_status / start a new task; do not write into an unconfirmed state.'
  } else if (flight) {
    next = inflightNote(flight)
  } else if (p.freshness.result_stale) {
    next = p.freshness.stale_reason === 'goal_change'
      ? 'Goal/route changed after validation (goal_revision ' + (task.validated_goal_revision || 1) + '→' + (task.goal_revision || 1) + '): previous checks do not cover the new goal — re-run code_check(run=true), or code_audit on route=review.'
      : p.freshness.stale_reason === 'pending_work'
        ? 'Background result indeterminate: re-run code_check(run=true) before trusting the prior validation.'
        : 'Files changed after validation: re-run code_check(run=true) to refresh evidence.'
  } else if (task.result_kind === 'validated') {
    next = 'Selected checks passed; re-read (code_read) if you need details, or patch the next change.'
  } else if (task.result_kind === 'partial') {
    next = na && na.note ? na.note : 'Edit applied but not validated: run code_check(run=true).'
  } else {
    next = 'Locate/read candidates (code_read), then preview a change with code_patch.'
  }
  if (!flight && completion && !isTerminalLifecycle(task.lifecycle)) next = completion.note // 14-B AC03：done 空动作口径覆盖
  // M3：检查尝试已停止、效果未核时，resume 的 next_step 必须与 next_action 同口径（不得再写「Selected checks passed」）。
  if (!flight && !completion && !isTerminalLifecycle(task.lifecycle) && p.progress === 'indeterminate' && na && na.note) next = na.note
  return envelope({
    task: taskHeader(task),
    observation: {
      summary: `Resume brief for ${task.task_id} (route=${task.route}, node=${task.node}, lifecycle=${task.lifecycle}, result_kind=${task.result_kind || '-'}${p.freshness.result_stale ? ', result_stale: ' + p.freshness.stale_reason : ''}).`,
      goal: task.goal, route: task.route, node: task.node, lifecycle: task.lifecycle,
      ...(task.lifecycle === 'completed' ? {
        closure_outcome: task.completion?.closure_outcome || 'legacy_unknown',
        normally_completed: task.completion?.closure_outcome === 'normal',
        verification: task.completion?.verification || 'unknown',
        unresolved: task.completion?.unresolved || [],
      } : {}),
      result_kind: task.result_kind || null, result_stale: p.freshness.result_stale, task_evidence_stale: p.freshness.result_stale, stale_reason: p.freshness.stale_reason, goal_revision: p.goal_revision, progress: p.progress,
      cancel_reason: task.cancel_reason || null,
      index_scope: task.index_scope || null,
      stale_evidence: p.freshness.stale_evidence,
      materials: matWin.items.map(m => ({ read_ref: m.read_ref, canonical_path: m.canonical_path || null, locator: m.locator || null, symbol: m.symbol || null, file_version: m.file_version || null, symbol_version: m.symbol_version || null })),
      materials_truncated: matWin.truncated,
      materials_omitted: matWin.omitted,
      write_bases: writeBases.items, write_bases_total: writeBases.total, write_bases_omitted: writeBases.omitted,
      write_bases_note: 'current=true only when the recorded file_version still matches current bytes; false/unknown is not a ready base. No auto-rebase.',
      latest_operation: lastOp ? opSummary(lastOp) : null,
      pending_operations: pendingOf(task).map(opSummary),
      pending_jobs: liveJobs(workspaceDir, task.task_id),
      ...(effectReview ? { effect_unknown: true, effect_review: effectReview } : {}),
      evidence: evWin.items.map(evSummary),
      evidence_truncated: evWin.truncated,
      evidence_omitted: evWin.omitted,
      next_step: next,
    },
    allowed_actions: allowed,
    extra: {
      result_kind: task.result_kind || null, resume: true,
      next_action: na,
      ...(completion ? { progress: completion.progress, mechanical_requirements_met: completion.mechanical_requirements_met, goal_judgment: completion.goal_judgment } : {}),
    },
  })
}

function doExpand(task, ref) {
  if (typeof ref !== 'string' || !ref) {
    return makeError('missing_parameter', 'ref is required for action=expand', 'Pass an evidence_id, operation_id, read_ref, or "candidates".')
  }
  const ev = (task.evidence || []).find(e => e.evidence_id === ref)
  if (ev) return envelope({ task: taskHeader(task), observation: { summary: `Evidence ${ref} (${ev.kind}=${ev.result}).`, kind: 'evidence', item: ev }, allowed_actions: ['code_control', 'code_read', 'code_status'] })
  const op = (task.operations || []).find(o => o.operation_id === ref)
  if (op) return envelope({ task: taskHeader(task), observation: { summary: `Operation ${ref} (${op.kind}, state=${op.state}).`, kind: 'operation', item: op }, allowed_actions: ['code_control', 'code_read', 'code_status'] })
  const mat = (task.materials || []).find(m => m.read_ref === ref)
  if (mat) return envelope({ task: taskHeader(task), observation: { summary: `Material ${ref} (${mat.canonical_path || 'unknown'}).`, kind: 'material', item: mat }, allowed_actions: ['code_control', 'code_read', 'code_status'] })
  const wb = (task.write_bases || []).find(b => b.read_ref === ref)
  if (wb) return envelope({ task: taskHeader(task), observation: { summary: `Write base ${ref} (${wb.canonical_path || 'unknown'}).`, kind: 'write_base', item: wb, note: 'A write base is a candidate, not a guarantee. Compare its file_version with current bytes before reuse; do not auto-rebase.' }, allowed_actions: ['code_control', 'code_read', 'code_patch', 'code_batch'] })
  if (ref === 'candidates') return envelope({ task: taskHeader(task), observation: { summary: `${(task.candidates || []).length} candidate(s).`, kind: 'candidates', items: task.candidates || [] }, allowed_actions: ['code_control', 'code_read'] })
  return makeError('unknown_ref', `No evidence/operation/material/candidates match ref: ${ref}`, 'Use an id returned by code_control status.')
}

function doCancel(workspaceDir, task, args) {
  if (task.lifecycle === 'cancelled') {
    return envelope({ task: taskHeader(task), observation: { summary: `Task ${task.task_id} is already cancelled (closure_outcome=${task.closure_outcome || 'legacy_unknown'}).`, cancelled: true, closed: true, idempotent: true, closure_outcome: task.closure_outcome || 'legacy_unknown', normally_completed: false }, allowed_actions: ['code_control'] })
  }
  // Q4：completed/done/abandoned 已经是关闭态；cancel 不能把它们改写成 cancelled，
  // 否则会抹掉 complete 的 closure_outcome/verification 记录。
  if (isTerminalLifecycle(task.lifecycle)) {
    return makeError('task_terminal', `task ${task.task_id} lifecycle=${task.lifecycle}; cancel only applies to an active task.`, 'This task is already closed; start a new code_task for new work. Completed tasks are not reopenable.')
  }
  if (!isActiveLifecycle(task.lifecycle)) {
    return makeError('task_lifecycle_unknown', `task ${task.task_id} lifecycle=${task.lifecycle ?? 'missing'} is not active; refusing to cancel an unconfirmed state.`, 'Re-read code_status; if the task record is corrupt, start a new code_task. Do not mutate a task whose lifecycle cannot be confirmed.')
  }
  // §7.2：有在途写入（prepared/running）时 Task 不提前显示取消完成
  // live 审查 I4：无 request_id 的 async check 不产生 op，但 job 仍在跑——必须把 live job 也算在途，
  // 否则 cancel 宣称成功、job 完成后仍会把 validated 写进已取消任务
  // 第二轮审查：indeterminate 无活 writer（否则早已被收口/重试核对）——cancel 时收口为 abandoned 并放行，
  // 否则待办 op 永久阻塞 cancel、task 永不 terminal、prune 永不回收
  const pending = pendingOf(task)
  const blocking = pending.filter(o => o.state !== 'indeterminate')
  const indeterminate = pending.filter(o => o.state === 'indeterminate')
  const running = liveJobs(workspaceDir, task.task_id)
  if (blocking.length || running.length) {
    return envelope({
      task: taskHeader(task),
      observation: {
        summary: `Cannot confirm cancel: ${blocking.length} operation(s) in-flight${running.length ? ` and ${running.length} live job(s)` : ''} (cancel ≠ rollback). Resolve them first, or cancel the job via code_control(action="cancel_job").`,
        cancelled: false, ambiguous: true, blocked_by: blocking.map(opSummary), pending_jobs: running,
      },
      allowed_actions: ['code_control', 'code_check', 'code_status'],
    })
  }
  const now = new Date().toISOString()
  const abandonedIds = indeterminate.map(o => o.operation_id)
  const prevNode = task.node || null
  // Q4：cancel 是既有的「非正常关闭」入口，不是完成。
  // 有成功/不确定写入 → closure_outcome=incomplete（验证/效果未满足）；纯只读 → abandoned。
  // 两者都明确 normally_completed=false，不会让消费者把取消当正常完成。
  // abandoned 也是「写入可能已发生」：cancel→reopen 后再 cancel 不能降级成 abandoned/not_attempted。
  const hasWrite = (task.operations || []).some(o => isWriteOperation(o) && ['succeeded', 'indeterminate', 'abandoned'].includes(o.state))
  const closureOutcome = hasWrite ? 'incomplete' : 'abandoned'
  const verification = hasWrite ? 'unverified' : 'not_attempted'
  // LH-CA-01 v1.2 F6：cancel 可以收口 indeterminate（既有合同），但不能把它说成「没发生过」。
  // 效果未知的写入必须带核对清单，恢复资产（materials/operations/evidence）原样保留。
  const effectReview = indeterminate.map(o => ({
    operation_id: o.operation_id || null,
    kind: o.kind || null,
    file: o.file || null,
    state: o.state,
    known: { operation_id: o.operation_id || null, kind: o.kind || null, file: o.file || null, state: o.state, result_kind: o.result_kind || null, request_id: o.request_id || null },
    unknown: ['whether the pending write/operation completed', 'file hashes of any partially written files'],
    effect_judgment: 'host_required',
    do_not: ['Treat cancel as a rollback.', 'Assume the pending write did not happen.', 'Delete the retained materials/operations/evidence before checking the workspace.'],
  }))
  const cas = updateTaskCas(workspaceDir, task.task_id, task.revision, (t) => {
    t.lifecycle = 'cancelled'
    t.closure_outcome = closureOutcome
    if (prevNode) t.cancelled_from_node = prevNode
    t.node = 'cancelled'
    if (args?.reason) t.cancel_reason = args.reason
    if (abandonedIds.length) {
      const ids = new Set(abandonedIds)
      t.operations = (t.operations || []).map(o => ids.has(o.operation_id)
        ? { ...o, state: 'abandoned', updated: now, reason: 'cancel: outcome indeterminate, abandoned (cancel ≠ rollback)' }
        : o)
    }
    return { type: 'lifecycle', data: { lifecycle: 'cancelled', node: 'cancelled', prev_node: prevNode, closure_outcome: closureOutcome, verification, normally_completed: false, reopen_hint: 'code_control(action="reopen")', reason: args?.reason || null, abandoned_operations: abandonedIds } }
  })
  if (!cas.ok) return makeError(cas.code === 'REVISION_CONFLICT' ? 'revision_conflict' : 'task_not_found', `cancel failed: ${cas.code}`, 'Retry with the current revision.')
  return envelope({
    task: taskHeader(cas.task),
    observation: {
      summary: `Task ${task.task_id} cancelled${args?.reason ? ` (${args.reason})` : ''}${abandonedIds.length ? `; ${abandonedIds.length} indeterminate operation(s) abandoned` : ''}. closure_outcome=${closureOutcome}, verification=${verification}; this is NOT a normal completion. cancel ≠ rollback (code_control(action="reopen") to continue).`,
      cancelled: true, closed: true, normally_completed: false, closure_outcome: closureOutcome, verification,
      reason: args?.reason || null, cancel_reason: args?.reason || null, abandoned_operations: abandonedIds,
      ...(effectReview.length ? { effect_unknown: true, effect_review: effectReview } : {}),
      recovery_assets_retained: true,
    },
    allowed_actions: ['code_control'],
  })
}

// Q4（2026-12-02 专家裁决）：complete 不是验证结果，也不是「跑过测试」的同义词。
// 关闭动作、验证满足、用户验收必须分开：
//  · pending/indeterminate/live job/待恢复义务 → 拒绝关闭（不能借 complete 跳过恢复）
//  · 写任务：只有当前 goal_revision 的 validated 才允许 closure_outcome=normal
//  · 写任务无当前验证证据：正常 complete 拒绝；调用方可显式 closure_mode=incomplete + reason，
//    此时 lifecycle=completed 但 completed=false / closure_outcome=incomplete / unresolved 保留
//  · 只读/诊断：正常关闭，verification=not_applicable（诊断结论未知仍是未知，不冒充已验证）
//  · 任何 force/allow_unverified/skip_verification 参数都拒绝，不能由工具参数自授豁免
function doComplete(workspaceDir, task, p, args) {
  const closureMode = args?.closure_mode
  if (closureMode != null && closureMode !== 'normal' && closureMode !== 'incomplete') {
    return makeError('invalid_input', `closure_mode must be 'normal' or 'incomplete' (got ${String(closureMode)})`, 'Omit it for normal close, or pass closure_mode="incomplete" with reason to keep an unmet verification obligation visible.')
  }
  const waiverKeys = ['force', 'allow_unverified', 'skip_verification', 'waive_verification']
  const attemptedWaiver = waiverKeys.find(k => args?.[k] === true || args?.[k] === 'true')
  if (attemptedWaiver) {
    return makeError('invalid_input', `complete does not accept ${attemptedWaiver}: verification cannot be waived by a tool parameter.`, 'Run code_check (run=true) for the current revision, or pass closure_mode="incomplete" with reason — that records an incomplete close, not a normal completion.')
  }

  if (task.lifecycle === 'completed') {
    const closureOutcome = task.completion?.closure_outcome || 'legacy_unknown'
    const verification = task.completion?.verification || 'unknown'
    const normally = closureOutcome === 'normal'
    return envelope({
      task: taskHeader(task),
      observation: {
        summary: normally
          ? `Task ${task.task_id} is already completed normally (verification=${verification}).`
          : `Task ${task.task_id} is already closed (lifecycle=completed, closure_outcome=${closureOutcome}, verification=${verification}); this is not a normal completion record.`,
        closed: true, completed: normally, normally_completed: normally, idempotent: true, lifecycle: 'completed',
        closure_outcome: closureOutcome, verification,
        unresolved: task.completion?.unresolved || [],
        completed_at: task.completed_at || null,
      },
      allowed_actions: ['code_control', 'code_status'],
    })
  }
  if (['cancelled', 'done', 'abandoned'].includes(String(task.lifecycle || ''))) {
    return makeError('task_terminal', `task ${task.task_id} lifecycle=${task.lifecycle}; complete only applies to an active task.`, 'Cancelled/done/abandoned tasks cannot be completed; start a new code_task, or reopen a cancelled task first.')
  }
  if (!isActiveLifecycle(task.lifecycle)) {
    return makeError('task_lifecycle_unknown', `task ${task.task_id} lifecycle=${task.lifecycle ?? 'missing'} is not a known active state; refusing to close it as completed.`, 'Re-read code_status; if the task record is corrupt, start a new code_task. Do not manufacture a completed lifecycle.')
  }

  const pending = pendingOf(task)
  const running = liveJobs(workspaceDir, task.task_id)
  const effectReviewBase = indeterminateReview(task, { workspaceDir })
  // cancel→reopen 后的 abandoned 写入仍是未核对效果，不能被 normal close 越过。
  const abandonedWrites = (task.operations || []).filter(o => o?.state === 'abandoned' && isWriteOperation(o))
  const abandonedReview = abandonedWrites.map(o => ({
    operation_id: o.operation_id || null,
    kind: o.kind || null,
    file: o.file || null,
    state: o.state,
    effect_judgment: 'host_required',
    unknown: ['whether the abandoned write actually happened', 'file hashes of any partially written files'],
    do_not: ['Treat reopen as proof the write did not happen.', 'Close normally without checking the workspace.'],
  }))
  const effectReview = [...(Array.isArray(effectReviewBase) ? effectReviewBase : (effectReviewBase ? [effectReviewBase] : [])), ...abandonedReview]
  const unresolvedEffect = effectReview.length
  // DSH 体检 P3（complete 死局）：cancel→reopen 后 abandoned 写操作永远留在 effect_review 里，
  // 正常与 incomplete 关闭都被挡、且无 reconcile 动作——任务变死局只能再 cancel。
  // 出口：live job 与 pending（prepared/indeterminate，仍可经同 request_id 重试核对）仍硬挡
  // （F6 语义不变）；仅剩 abandoned 效果（cancel 已放弃恢复、无重试路径）时允许显式
  // incomplete 关闭（closure_mode=incomplete + reason），未决项记入 completion.unresolved
  // 与 unresolved_effects——不冒充正常完成，也不假装跳过恢复。
  const bypassedEffects = !pending.length && abandonedWrites.length > 0 && closureMode === 'incomplete' && !running.length
    ? { pending_operations: pending.map(opSummary), effect_review: effectReview }
    : null
  if (running.length || ((pending.length || unresolvedEffect) && !bypassedEffects)) {
    return envelope({
      task: taskHeader(task),
      observation: {
        summary: `Cannot close: ${pending.length} operation(s) unresolved${running.length ? ` and ${running.length} live job(s)` : ''}${unresolvedEffect ? ` and ${unresolvedEffect} unresolved effect review(s)` : ''}. Resolve/reconcile them first; completion is not a way to skip recovery.`,
        closed: false, completed: false, closure_outcome: 'blocked', verification: 'unknown',
        blocked_by: pending.map(opSummary), pending_jobs: running,
        ...(unresolvedEffect ? { effect_unknown: true, effect_review: effectReview } : {}),
      },
      allowed_actions: ['code_control', 'code_check', 'code_status'],
      // 0.7.3 复验 P1：blocked 回执的出口必须与真守卫一致——pending/live job 存在时
      // closure_mode=incomplete 同样被拒（上方 bypassedEffects 只豁免 abandoned-only），
      // 旧回执却用 next_action 点名 incomplete，模型照做被同句拒绝（「工具让你做的动作正是它拒绝的动作」）。
      // 按情形分派真实出口；三条出口都保留（reconcile / 查文件 / cancel→reopen→incomplete 明示放弃），
      // cancel→reopen 在这里点名而非藏着（它不是证明，只是不冒充完成的弃疗路径，效果仍记 unresolved）。
      extra: {
        next_step: pending.length
          ? 'Exits: (1) if a pending operation has a request_id, retry the original write with the same request_id to reconcile it; (2) code_read the listed affected files (effect_review[].files / blocked_by) and compare with the operation record to judge what actually happened; (3) if no safe reconcile path exists, cancel the task (its operations become abandoned), reopen it, then close explicitly incomplete (closure_mode="incomplete" + reason) — unverified effects are recorded in completion.unresolved, not hidden. While pending operations exist, closure_mode="incomplete" is also rejected by design (completion must not skip recovery) — do not retry it until they are gone. There is no reconcile action; reopen/cancel is not proof of what happened.'
          : running.length
            ? 'Exits: wait for the live job(s) to finish (code_control action="job" / code_status to re-check), or cancel the job first; then close. While jobs are live, closure_mode="incomplete" is also rejected.'
            : 'Exits: close explicitly incomplete (closure_mode="incomplete" + reason) — unverified abandoned effects are recorded in completion.unresolved, not hidden.',
        next_action: (!pending.length && !running.length && abandonedWrites.length > 0)
          ? { tool: 'code_control', args: { workspace_dir: workspaceDir, task_id: task.task_id, action: 'complete', closure_mode: 'incomplete' }, note: 'Add reason="<why closing with unverified effects>". Live jobs still hard-block this path.' }
          : { tool: 'code_status', args: { workspace_dir: workspaceDir, task_id: task.task_id }, note: 'Pending operations/live jobs must be resolved first; next_step lists the real exits (same-request_id reconcile, inspect the listed files, or cancel→reopen→incomplete). Retrying closure_mode="incomplete" now will be rejected again.' },
      },
    })
  }

  const now = new Date().toISOString()
  const hasWrite = (task.operations || []).some(o => isWriteOperation(o) && o.state === 'succeeded')
  const writeUnknown = writeScopeUnknown(task)
  const currentGoalRevision = task.goal_revision || 1
  const validatedGoalRevision = task.validated_goal_revision || currentGoalRevision
  // §3.2：只认当前 goal_revision 的检查证据；旧 revision 的通过不能覆盖当前目标。
  const currentChecks = currentEvidence(task)
    .filter(e => ['test', 'typecheck', 'lint'].includes(String(e?.kind || '')))
    .filter(e => (e.goal_revision ?? 1) === currentGoalRevision)
  const currentFailures = currentChecks.filter(e => e.result !== 'passed')
  const currentSkipped = currentChecks.filter(e => ['skipped', 'unavailable'].includes(String(e?.result || '')))
  // 只让「当前检查证据」的陈旧阻断验证；无关的 audit/analysis 陈旧不应让 current test 失效。
  const staleIds = new Set(p.freshness.stale_evidence || [])
  const staleChecks = currentChecks.filter(e => staleIds.has(e.evidence_id))
  const validationCurrent = task.result_kind === 'validated'
    && staleChecks.length === 0
    && validatedGoalRevision === currentGoalRevision
  // V4：只有 verify_pipeline 委派产生的证据能证明“跑过并通过”；
  // 模型自报/来源不明的 passed 不能提高权限（旧记录缺 source，保守视为未证明）。
  const trustedCheck = (e) => e?.source === 'verify_pipeline' && e?.provenance?.via === 'delegate'
  const passedCurrent = currentChecks.filter(e => e.result === 'passed' && trustedCheck(e))
  const passedKinds = [...new Set(passedCurrent.map(e => e.kind))]
  // §3.2：代码写入必须有当前 test 证据覆盖所有被写文件；lint/typecheck/readback 不能替代。
  const norm = (f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')
  const writtenFiles = [...new Set(writeFilesOf(task).map(norm))].filter(Boolean)
  // §3.2：任何成功写入都要求当前行为测试覆盖全部被写文件；
  // 不按扩展名猜「这个写不需要测试」——没有策略引擎时保持保守。
  const behaviorRequired = hasWrite
  const testCovered = new Set()
  let testScopeTruncated = false
  for (const e of passedCurrent.filter(e => e.kind === 'test')) {
    if (e.depends_on_truncated || e.depends_on?.truncated) testScopeTruncated = true
    for (const d of (e.depends_on || [])) if (d?.file) testCovered.add(norm(d.file))
  }
  // 写范围未知（例如 invoke_capability 只有 effects、没有 files）时不能当成已覆盖。
  const behaviorCovered = !behaviorRequired
    || (!writeUnknown && writtenFiles.length > 0 && !testScopeTruncated && writtenFiles.every(f => testCovered.has(f)))
  const verificationSatisfied = hasWrite
    ? (validationCurrent && currentFailures.length === 0 && behaviorCovered)
    : currentFailures.length === 0
  const verification = hasWrite
    ? (verificationSatisfied ? 'validated' : 'unverified')
    : (verificationSatisfied ? 'not_applicable' : 'unverified')
  const unresolved = []
  if (!verificationSatisfied) {
    if (behaviorRequired && !behaviorCovered) unresolved.push(writeUnknown ? 'write_scope_unknown' : 'behavior_test')
    if (currentFailures.length) unresolved.push(currentSkipped.length === currentFailures.length ? 'current_check_skipped' : 'current_check_failed')
    if (hasWrite && task.result_kind !== 'validated') unresolved.push('validation_not_passed')
    if (hasWrite && staleChecks.length) unresolved.push('validation_stale')
    if (hasWrite && validatedGoalRevision !== currentGoalRevision) unresolved.push('validation_revision_mismatch')
  }
  const unresolvedUnique = [...new Set(unresolved)]
  if (bypassedEffects) unresolvedUnique.push('effect_review_unresolved')

  if (closureMode === 'incomplete') {
    if (verificationSatisfied && !bypassedEffects) {
      return makeError('invalid_input', 'task verification is satisfied; closure_mode="incomplete" would hide a satisfied obligation.', 'Use normal close (omit closure_mode) or run the required checks again if the evidence is wrong.')
    }
    if (typeof args?.reason !== 'string' || !args.reason.trim()) {
      return makeError('missing_parameter', 'closure_mode="incomplete" requires reason', 'Pass a short reason describing why the task is being closed without current verification.')
    }
  }

  if (!verificationSatisfied && closureMode !== 'incomplete') {
    // 补救动作必须跟着失败原因走：audit 陈旧时 code_check 无法刷新；写范围未知时也不能假装查过。
    const onlyFailures = currentFailures.length > 0 && !hasWrite
    const nextArgs = onlyFailures
      ? { workspace_dir: workspaceDir, task_id: task.task_id, ...checkReuseArgs(task, currentFailures.map(e => e.kind).filter(Boolean).length ? currentFailures.map(e => e.kind) : ['test'], { workspaceDir }), run: true }
      : { workspace_dir: workspaceDir, task_id: task.task_id, ...checkReuseArgs(task, ['test'], { workspaceDir }), run: true }
    // 有当前失败时优先重跑 check；audit 只在纯 audit 陈旧时才是补救动作。
    const nextTool = (hasWrite || currentFailures.length) ? 'code_check' : (p.freshness.stale_reason === 'file_change' && p.freshness.stale_evidence?.length ? 'code_audit' : 'code_check')
    return envelope({
      task: taskHeader(task),
      observation: {
        summary: `Cannot close normally: current applicable verification is not satisfied (result_kind=${task.result_kind || 'partial'}, verification=unverified, unresolved=${unresolvedUnique.join(',') || 'verification'}). Run the appropriate current-revision check, or close explicitly incomplete with closure_mode="incomplete" + reason — that keeps the unmet obligation visible and is NOT a normal completion.`,
        closed: false, completed: false, closure_outcome: 'blocked', verification: 'unverified',
        result_kind: task.result_kind || null, result_stale: !!p.freshness.result_stale,
        stale_reason: p.freshness.stale_reason || null, unresolved: unresolvedUnique,
        ...(writeUnknown ? { write_scope_unknown: true } : {}),
        verification_scope: { written_files: writtenFiles, behavior_test_required: behaviorRequired, behavior_test_covered: behaviorCovered, current_check_kinds: passedKinds, current_failures: currentFailures.map(e => ({ kind: e.kind, result: e.result, evidence_id: e.evidence_id || null })), current_skipped: currentSkipped.map(e => ({ kind: e.kind, result: e.result, evidence_id: e.evidence_id || null })), test_scope_truncated: testScopeTruncated },
      },
      allowed_actions: nextTool === 'code_audit' ? ['code_audit', 'code_control', 'code_status'] : ['code_check', 'code_control', 'code_status'],
      extra: {
        next_action: nextTool === 'code_audit'
          ? { tool: 'code_audit', args: { workspace_dir: workspaceDir, task_id: task.task_id }, note: 'Refresh stale audit evidence, then complete normally. Or close incomplete explicitly; do not use a force/waiver parameter.' }
          : { tool: 'code_check', args: nextArgs, note: nextArgs.verifier === 'exit' ? 'Run the current-revision checks with verifier="exit" (the command already ran exit 0 with no recognized protocol — re-running protocol would skip again), then complete normally. Or close incomplete explicitly; do not use a force/waiver parameter.' : 'Run the current-revision checks, then complete normally. Or close incomplete explicitly; do not use a force/waiver parameter.' },
        next_step: 'Required verification is not satisfied. Normal completion is refused; refresh the current evidence or use closure_mode="incomplete" with reason.',
      },
    })
  }

  const closureOutcome = verificationSatisfied && !bypassedEffects ? 'normal' : 'incomplete'
  const normallyCompleted = closureOutcome === 'normal'
  const prevNode = task.node || null
  const completion = {
    result: normallyCompleted ? 'completed' : 'incomplete',
    closure_outcome: closureOutcome,
    normally_completed: normallyCompleted,
    verification,
    verification_kinds: passedKinds,
    verified_goal_revision: verificationSatisfied ? validatedGoalRevision : null,
    verification_scope: { written_files: writtenFiles, behavior_test_required: behaviorRequired, behavior_test_covered: behaviorCovered, ...(writeUnknown ? { write_scope_unknown: true } : {}), current_check_kinds: passedKinds, current_failures: currentFailures.map(e => ({ kind: e.kind, result: e.result, evidence_id: e.evidence_id || null })), current_skipped: currentSkipped.map(e => ({ kind: e.kind, result: e.result, evidence_id: e.evidence_id || null })), test_scope_truncated: testScopeTruncated },
    unresolved: unresolvedUnique,
    ...(bypassedEffects ? { unresolved_effects: bypassedEffects } : {}),
    result_kind: task.result_kind || null,
    note: args?.reason || null,
    completed_at: now,
    completed_from_node: prevNode,
    ...(p.freshness.result_stale ? { result_stale: true, stale_reason: p.freshness.stale_reason || null } : {}),
  }
  let cas
  try {
    cas = updateTaskCas(workspaceDir, task.task_id, task.revision, (t) => {
      t.lifecycle = 'completed'
      if (prevNode) t.completed_from_node = prevNode
      t.node = 'completed'
      t.completed_at = now
      t.completion = completion
      if (args?.reason) t.completion_reason = args.reason
      return {
        type: 'lifecycle',
        data: {
          lifecycle: 'completed', node: 'completed', prev_node: prevNode,
          closure_outcome: closureOutcome, verification, verification_kinds: passedKinds,
          unresolved: unresolvedUnique, result_kind: task.result_kind || null, reason: args?.reason || null,
          // F2/F3/F4：事件是权威；快照丢失后这些字段必须能完整重建。
          completed_at: now, normally_completed: normallyCompleted,
          verification_scope: completion.verification_scope,
          // F2/F3：closure 的补充字段也必须随事件落盘，否则重建只剩部分语义。
          result_stale: !!p.freshness.result_stale, stale_reason: p.freshness.stale_reason || null,
          verified_goal_revision: verificationSatisfied ? validatedGoalRevision : null,
        },
      }
    })
  } catch (e) {
    // F1：事件写失败 → 不报完成。F2/F3：事件已提交、快照写失败 → 事件是权威，报 committed + repair pending。
    let after = null
    try { after = getTask(workspaceDir, task.task_id) } catch {}
    if (after && after.lifecycle === 'completed') {
      const outcome = after.completion?.closure_outcome || closureOutcome
      const normally = outcome === 'normal'
      return envelope({
        task: taskHeader(after),
        observation: {
          summary: normally
            ? `Task ${task.task_id} closed normally; the completion event is committed, but the snapshot write failed (${e?.code || e?.message || 'persistence_error'}). Snapshot repair is pending.`
            : `Task ${task.task_id} closed INCOMPLETE; the completion event is committed, but the snapshot write failed (${e?.code || e?.message || 'persistence_error'}). Snapshot repair is pending; this is still NOT a normal completion.`,
          closed: true, completed: normally, normally_completed: normally, lifecycle: 'completed',
          closure_outcome: outcome,
          verification: after.completion?.verification || verification,
          verification_kinds: after.completion?.verification_kinds || passedKinds,
          unresolved: after.completion?.unresolved || unresolvedUnique,
          completed_at: after.completed_at || now,
          persistence: { event: 'committed', snapshot: 'failed', error: e?.code || e?.message || 'persistence_error', authority: 'event_log', repair: 'getTask/status rebuilds the snapshot; do not retry as a new write' },
        },
        allowed_actions: ['code_control', 'code_status'],
        extra: { next_step: 'The close event is authoritative. Snapshot repair is pending; re-read status. Do not treat this as a normal completion if closure_outcome=incomplete.' },
      })
    }
    return makeError('persistence_failed', `complete did not commit: ${e?.code || e?.message || 'event write failed'}`, 'The task is still active (or its state is unknown). Re-read code_status before retrying; do not assume the close succeeded.', { event_committed: false, lifecycle: after?.lifecycle ?? null, retryable: true })
  }
  if (!cas.ok) return makeError(cas.code === 'REVISION_CONFLICT' ? 'revision_conflict' : 'task_not_found', `complete failed: ${cas.code}`, 'Retry with the current revision.')
  return envelope({
    task: taskHeader(cas.task),
    observation: {
      summary: normallyCompleted
        ? `Task ${task.task_id} closed normally (closure_outcome=normal, verification=${verification}, result_kind=${task.result_kind || '-'}). This is a lifecycle close; it does not mean user acceptance or deployment.`
        : `Task ${task.task_id} closed INCOMPLETE (closure_outcome=incomplete, verification=unverified, unresolved=${unresolvedUnique.join(',') || 'verification'}). This is NOT a normal completion and does not mean tests passed. Start a new code_task to finish the work; completed tasks cannot be reopened.`,
      closed: true, completed: normallyCompleted, normally_completed: normallyCompleted,
      lifecycle: 'completed', closure_outcome: closureOutcome, verification,
      verification_kinds: passedKinds, unresolved: unresolvedUnique,
      verification_scope: completion.verification_scope,
      result_kind: task.result_kind || null, completed_at: now, completion_note: args?.reason || null,
      persistence: { event: 'committed', snapshot: 'committed', authority: 'event_log' },
    },
    allowed_actions: ['code_control', 'code_status'],
    extra: { next_step: normallyCompleted
      ? 'Closure is a lifecycle close, not a validation or acceptance result. For new work start a new code_task; cancelled tasks can be reopened, completed tasks cannot.'
      : 'This task is closed incomplete: the unmet verification obligation is recorded and was not waived. Start a new code_task to finish the work; do not treat this close as a pass.' },
  })
}

// LH-001：显式恢复（cancel 的对称出口）——仅 cancelled 任务可 reopen；在途操作/活 job 拒绝。
function doReopen(workspaceDir, task, args) {
  if (task.lifecycle !== 'cancelled') {
    return makeError('not_cancelled', `task ${task.task_id} lifecycle=${task.lifecycle}; reopen only applies to a cancelled task.`, 'Only cancelled tasks can be reopened.')
  }
  const pending = pendingOf(task).filter(o => !['indeterminate', 'abandoned'].includes(o.state))
  const running = liveJobs(workspaceDir, task.task_id)
  if (pending.length || running.length) {
    return envelope({
      task: taskHeader(task),
      observation: {
        summary: `Cannot reopen: ${pending.length} operation(s) in-flight${running.length ? ` and ${running.length} live job(s)` : ''}. Resolve them first.`,
        reopened: false, blocked_by: pending.map(opSummary), pending_jobs: running,
      },
      allowed_actions: ['code_control', 'code_status'],
    })
  }
  const restoredNode = task.cancelled_from_node || 'read'
  const cas = updateTaskCas(workspaceDir, task.task_id, task.revision, (t) => {
    t.lifecycle = 'active'
    t.node = restoredNode
    // 旧的关闭结果只属于上一段生命周期；reopen 后不得继续投影成当前 closure/completion。
    delete t.closure_outcome
    delete t.completion
    delete t.completed_at
    delete t.completed_from_node
    delete t.cancelled_from_node
    return { type: 'lifecycle', data: { lifecycle: 'active', reopened: true, from: 'cancelled', node: restoredNode, reason: args?.reason || null } }
  })
  if (!cas.ok) return makeError(cas.code === 'REVISION_CONFLICT' ? 'revision_conflict' : 'task_not_found', `reopen failed: ${cas.code}`, 'Retry with the current revision.')
  return envelope({
    task: taskHeader(cas.task),
    observation: {
      summary: `Task ${task.task_id} reopened (lifecycle=active, node restored to ${restoredNode}). Writes are allowed again; cancel reason retained.`,
      reopened: true, from: 'cancelled', lifecycle: 'active', node: restoredNode, goal_revision: cas.task.goal_revision || 1,
      cancel_reason: cas.task.cancel_reason || null,
    },
    allowed_actions: ['code_read', 'code_status', 'code_patch', 'code_control'],
  })
}

function doSwitchRoute(workspaceDir, task, args) {
  // Q4：终态任务不能改路由/目标；那是新的工作，应新建任务。
  if (isTerminalLifecycle(task.lifecycle)) {
    return makeError('task_terminal', `task ${task.task_id} lifecycle=${task.lifecycle}; switch_route only applies to an active task.`, 'This task is closed; start a new code_task for new work.')
  }
  if (!isActiveLifecycle(task.lifecycle)) {
    return makeError('task_lifecycle_unknown', `task ${task.task_id} lifecycle=${task.lifecycle ?? 'missing'} is not active; refusing to change route on an unconfirmed state.`, 'Re-read code_status; if the task record is corrupt, start a new code_task.')
  }
  const route = args?.route
  if (!ROUTE_ENUM.has(route)) {
    return makeError('invalid_input', `route must be one of ${[...ROUTE_ENUM].join(', ')}`, 'Provide a valid route.')
  }
  const nextGoalRev = (task.goal_revision || 1) + 1
  const newGoal = typeof args?.goal === 'string' && args.goal.trim() ? args.goal : task.goal
  const cas = updateTaskCas(workspaceDir, task.task_id, task.revision, (t) => {
    t.route = route
    t.goal = newGoal
    t.goal_revision = nextGoalRev
    // C 档：route 已被使用者显式纠正 → 来源改为 explicit，并清掉旧的「命中词」证据。
    // 否则任务里会同时留着「新 route」和「旧推断证据」，下一位读者无从判断该信哪个。
    t.route_source = 'explicit'
    delete t.route_evidence
    return { type: 'route_changed', data: { route, goal: newGoal, goal_revision: nextGoalRev, route_source: 'explicit' } }
  })
  if (!cas.ok) return makeError(cas.code === 'REVISION_CONFLICT' ? 'revision_conflict' : 'task_not_found', `switch_route failed: ${cas.code}`, 'Retry with the current revision.')
  return envelope({
    task: taskHeader(cas.task),
    observation: {
      summary: `Route switched to ${route} (goal_revision ${nextGoalRev}). Prior evidence/materials retained; re-validate if the goal changed.`,
      route, goal: newGoal, goal_revision: nextGoalRev, evidence_retained: (task.evidence || []).length,
    },
    allowed_actions: ['code_control', 'code_read', 'code_check', 'code_status'],
  })
}

// 查询 job（单个或本任务全部）；不修改状态
function doJob(workspaceDir, task, args) {
  const jobId = args?.job_id
  if (jobId) {
    const j = getJob(workspaceDir, jobId)
    if (!j || j.task_id !== task.task_id) return makeError('job_not_found', `No job ${jobId} for task ${task.task_id}`)
    return envelope({ task: taskHeader(task), observation: { summary: `Job ${jobId} kind=${j.kind} state=${j.state}.`, job: j }, allowed_actions: ['code_control', 'code_check', 'code_status'] })
  }
  const jobs = listJobs(workspaceDir, { task_id: task.task_id })
  return envelope({ task: taskHeader(task), observation: { summary: `${jobs.length} job(s) for ${task.task_id}.`, jobs: jobs.map(jobSummary) }, allowed_actions: ['code_control', 'code_check', 'code_status'] })
}

// 取消 job（T13）：确认停止 → cancelled；无法确认 → ambiguous（≠ 回滚）
async function doCancelJob(workspaceDir, task, args) {
  const jobId = args?.job_id
  if (typeof jobId !== 'string' || !jobId) {
    return makeError('missing_parameter', 'job_id is required for action=cancel_job', 'Query with action="job" first.')
  }
  const j = getJob(workspaceDir, jobId)
  if (!j || j.task_id !== task.task_id) return makeError('job_not_found', `No job ${jobId} for task ${task.task_id}`)
  const r = await cancelJob(workspaceDir, jobId, { waitMs: args?.wait_ms || 5000 })
  const effectUnknown = !!(r.cancelled || r.ambiguous)
  // N2（0.5.14 Windows 复核）：取消后的核对指引用「已知事实 + 未知范围 + 宿主判断」，不编造哈希、不把停止当回滚。
  // M2（2026-10-19 专家 Windows 复核）：范围必须以**被取消的这个 job** 为权威——旧实现用 lastCheckParams，
  // 同任务里更早的带 request_id 检查（operation）会抢占：取消 scope-B/120000 的 job 却报 scope-A/30000。
  // 现在只按该 job 的 operation_id 关联补全；无关联时用 job.params 快照，找不到就如实说未记录。
  const jp = (j && typeof j.params === 'object' && j.params) || {}
  const checkCtx = checkScopeForJob(task, j) || (Array.isArray(jp.checks) && jp.checks.length
    ? { checks: [...jp.checks], workdir: jp.workdir != null ? jp.workdir : null, timeout: jp.timeout != null ? jp.timeout : null, verifier: jp.verifier || null, source: 'job' }
    : null)
  return envelope({
    task: taskHeader(task),
    observation: {
      summary: r.cancelled
        ? `Job ${jobId} cancelled (process stopped). Side effects are NOT verified (cancel ≠ rollback; stopped ≠ effect checked) — review effect_review before retrying.`
        : `Job ${jobId} state=${r.state}${r.ambiguous ? '; stop not confirmed (cancel ≠ rollback)' : ''}.`,
      job_id: jobId, cancelled: !!r.cancelled, confirmed: !!r.confirmed, ambiguous: !!r.ambiguous, state: r.state,
      stopped: !!r.cancelled,
      effect_unknown: effectUnknown,
      ...(effectUnknown ? {
        effect_review: [{
          job_id: jobId,
          kind: j.kind || null,
          operation_id: j.operation_id || null,
          state: r.state || null,
          stopped: !!r.cancelled,
          known: {
            ...(j.kind ? { kind: j.kind } : {}),
            ...(j.operation_id ? { operation_id: j.operation_id } : {}),
            ...(checkCtx ? { checks: checkCtx.checks } : {}),
            ...(checkCtx && checkCtx.workdir != null ? { workdir: checkCtx.workdir } : {}),
            ...(checkCtx && checkCtx.timeout != null ? { timeout: checkCtx.timeout } : {}),
            ...(checkCtx && checkCtx.verifier ? { verifier: checkCtx.verifier } : {}),
            ...(checkCtx?.source ? { scope_source: checkCtx.source } : {}),
            job_state: r.state || null,
          },
          unknown: ['file hashes of any partially written files (jobs do not record them)', 'whether the interrupted process completed its last write'],
          effect_judgment: 'host_required',
          host_check: checkCtx
            ? 'Process stopped. Re-run the recorded check(s) (' + checkCtx.checks.join(',') + ') in the SAME scope (workdir=' + (checkCtx.workdir != null ? checkCtx.workdir : '<workspace root>') + (checkCtx.timeout != null ? ', timeout=' + checkCtx.timeout : '') + (checkCtx.verifier ? ', verifier=' + checkCtx.verifier : '') + ') to re-establish the current revision state — that does not prove a rollback; judge the effect yourself.'
            : 'Inspect the workspace for partial effects you can observe. No check scope was recorded for this job; do not invent hashes.',
          do_not: ['Treat the stop as a rollback (cancel ≠ rollback).', 'Blind-replay the same request_id.', 'Force-complete without checking the effect.'],
        }],
      } : {}),
    },
    allowed_actions: ['code_control', 'code_check', 'code_status'],
  })
}

// 13-B：陈旧判定统一走 workflow/evidence.effectiveState（三出口共用；原 computeStale 逻辑迁入）

function allowedAfter(task, stale) {
  // Q4：终态只给读/状态/控制，不再推荐 code_patch/code_check；未知 lifecycle 也不推荐写入。
  if (isTerminalLifecycle(task.lifecycle)) {
    return task.lifecycle === 'cancelled' ? ['code_control', 'code_read'] : ['code_control', 'code_status', 'code_read']
  }
  if (!isActiveLifecycle(task.lifecycle)) return ['code_control', 'code_status']
  const a = new Set(['code_control', 'code_status', 'code_read'])
  if (task.result_kind === 'validated' && !stale) a.add('code_read')
  else { a.add('code_patch'); a.add('code_check') }
  if (stale) a.add('code_check')
  return [...a]
}