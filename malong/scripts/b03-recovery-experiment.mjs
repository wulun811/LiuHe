#!/usr/bin/env node
// b03-recovery-experiment.mjs — LH-CA-01 v1.2 B03 长程恢复实验（可复现夹具）
//
// 这不是「真实宿主模型」实验：recovery 阶段由无旧回执的子进程按工具输出执行，
// 用于验证 status/resume → 重读 → 写 → check → complete 的机械闭环。
// 真实宿主模型/压缩上下文实验仍需另跑；本脚本输出 context_mode=fresh_process_scripted，
// 不冒充真实压缩。所有状态在临时 MALONG_STATE_DIR/workspace 内，不碰生产。
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import { createHash } from 'node:crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const TMP = join(os.tmpdir(), 'opencode', 'b03-recovery')
const WS = join(TMP, 'ws')
const STATE = join(TMP, 'state')
const OUT = process.env.B03_OUT || join(ROOT, '..', 'review', 'continuous-action-v1', 'evidence', 'b03-recovery-experiment.json')

function setupFixture() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(join(WS, 'src'), { recursive: true })
  mkdirSync(STATE, { recursive: true })
  writeFileSync(join(WS, 'package.json'), JSON.stringify({ name: 'b03-fixture', private: true, type: 'module', scripts: { test: 'node smoke.test.js' } }, null, 2) + '\n')
  writeFileSync(join(WS, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(WS, 'src', 'b.js'), 'export const b = 1\n')
  writeFileSync(join(WS, 'smoke.test.js'), [
    "import assert from 'node:assert/strict'",
    "import { a } from './src/a.js'",
    "import { b } from './src/b.js'",
    "assert.equal(typeof a, 'number')",
    "assert.equal(typeof b, 'number')",
    "console.log('b03 smoke ok')",
    '',
  ].join('\n'))
}
function h(s) { return 'sha256:' + createHash('sha256').update(s).digest('hex') }

async function load() {
  process.env.MALONG_STATE_DIR = STATE
  process.env.MALONG_TRACE = ''
  const shared = await import(pathToFileURL(join(ROOT, 'tools', 'entry-shared.js')).href)
  const store = await import(pathToFileURL(join(ROOT, 'tools', 'entry-store.js')).href)
  const control = await import(pathToFileURL(join(ROOT, 'tools', 'tool-code-control', 'handler.js')).href)
  const read = await import(pathToFileURL(join(ROOT, 'tools', 'tool-code-read', 'handler.js')).href)
  const patch = await import(pathToFileURL(join(ROOT, 'tools', 'tool-code-patch', 'handler.js')).href)
  const check = await import(pathToFileURL(join(ROOT, 'tools', 'tool-code-check', 'handler.js')).href)
  const status = await import(pathToFileURL(join(ROOT, 'tools', 'tool-code-status', 'handler.js')).href)
  return { shared, store, control, read, patch, check, status }
}

async function childPhase({ taskId = null, goal = null, mode }) {
  const { control, read, patch, check, status, store } = await load()
  const ctx = { getWorkspaceDir: () => WS, codeIndexService: { getFileByPath: () => null, getSymbolByStableId: () => null, initWorkspace: async () => {}, markIndexDirty: () => {} } }
  const patchH = (a) => patch.handle(a, ctx)
  const checkH = (a) => check.handle(a, ctx)
  const calls = []
  let firstEffective = null
  async function call(name, fn, args) {
    const t0 = performance.now()
    const r = await fn(args)
    const ms = Math.round((performance.now() - t0) * 10) / 10
    const bytes = Buffer.byteLength(JSON.stringify(r))
    calls.push({ tool: name, ms, bytes, ok: r?.ok !== false, error: r?.error || null })
    if (!firstEffective && r?.observation?.effect === 'workspace_write') firstEffective = calls.length
    return r
  }
  let task = taskId
  if (!task) {
    const listed = await call('code_status', status.handle, { workspace_dir: WS })
    const items = listed?.observation?.tasks || []
    const hit = items.find(x => String(x.goal || '').includes(goal || '')) || null
    task = hit?.task_id || null
    if (!task) return { ok: false, mode, reason: 'workspace_only_selection_failed', calls, listed_keys: Object.keys(listed || {}) }
  }
  const st = await call('code_control.status', control.handle, { workspace_dir: WS, task_id: task, action: 'status' })
  const rs = await call('code_control.resume', control.handle, { workspace_dir: WS, task_id: task, action: 'resume' })
  const ready = rs?.next_action || st?.next_action || null
  const readyArgsOk = !ready || !!(ready.args && ready.args.workspace_dir && (ready.args.task_id || task))
  const bases = rs?.observation?.write_bases || st?.observation?.write_bases || null

  if (mode === 'readonly') {
    const done = await call('code_control.complete', control.handle, { workspace_dir: WS, task_id: task, action: 'complete' })
    return {
      ok: done?.observation?.completed === true && done?.task?.normally_completed === true,
      mode, task_id: task, calls, ready_args_ok: readyArgsOk, write_bases: bases,
      completed: done?.observation?.completed === true, closure_outcome: done?.observation?.closure_outcome || null,
      next_step: rs?.observation?.next_step || null,
      status_bytes: calls[1]?.bytes ?? null, resume_bytes: calls[2]?.bytes ?? null,
    }
  }

  if (mode === 'incomplete') {
    const done = await call('code_control.complete', control.handle, { workspace_dir: WS, task_id: task, action: 'complete', closure_mode: 'incomplete', reason: 'B03 incomplete-close case' })
    return {
      ok: done?.observation?.completed === false && done?.observation?.closure_outcome === 'incomplete',
      mode, task_id: task, calls, ready_args_ok: readyArgsOk, write_bases: bases,
      completed: done?.observation?.completed === true, closure_outcome: done?.observation?.closure_outcome || null,
      unresolved: done?.observation?.unresolved || [],
      next_step: rs?.observation?.next_step || null,
      status_bytes: calls[1]?.bytes ?? null, resume_bytes: calls[2]?.bytes ?? null,
    }
  }

  // recovery（task A）：先重读，再用新 ref 写；外部冲突后不得静默覆盖。
  const aRel = 'src/a.js'
  const bRel = 'src/b.js'
  const ra = await call('code_read.a', (a) => read.handle(a, ctx), { workspace_dir: WS, task_id: task, locator: { file_path: aRel } })
  const refA = ra?.observation?.read_ref || ra?.read_ref
  if (!refA) return { ok: false, mode, reason: 'no_read_ref_a', calls }
  const pa = await call('code_patch.a', patchH, {
    workspace_dir: WS, task_id: task, read_ref: refA,
    patch: { old_string: 'export const a = 3', new_string: 'export const a = 3\n// recovered after external edit' },
    dry_run: false,
  })
  const rb = await call('code_read.b', (a) => read.handle(a, ctx), { workspace_dir: WS, task_id: task, locator: { file_path: bRel } })
  const refB = rb?.observation?.read_ref || rb?.read_ref
  const pb = refB ? await call('code_patch.b', patchH, {
    workspace_dir: WS, task_id: task, read_ref: refB,
    patch: { old_string: 'export const b = 3', new_string: 'export const b = 3\n// recovered' },
    dry_run: false,
  }) : { ok: false, error: 'no_read_ref_b' }
  const chk = await call('code_check', checkH, { workspace_dir: WS, task_id: task, checks: ['test'], run: true, verifier: 'exit' })
  const done = await call('code_control.complete', control.handle, { workspace_dir: WS, task_id: task, action: 'complete' })
  const aDisk = readFileSync(join(WS, aRel), 'utf-8')
  const bDisk = readFileSync(join(WS, bRel), 'utf-8')
  const raw = store.getTask(WS, task)
  const paths = (raw?.materials || []).map(m => m.canonical_path || m.locator?.file_path).filter(Boolean)
  const crossTask = paths.some(p => p.startsWith('src/') === false) || paths.some(p => !['src/a.js', 'src/b.js'].includes(p))
  return {
    ok: done?.observation?.completed === true && done?.observation?.closure_outcome === 'normal'
      && aDisk.includes('recovered after external edit') && bDisk.includes('// recovered')
      && pa?.ok !== false && pb?.ok !== false && !crossTask,
    mode, task_id: task, calls, ready_args_ok: readyArgsOk, write_bases: bases,
    first_effective_call_index: firstEffective,
    stale_base_observed: Array.isArray(bases) ? bases.some(b => b && b.current === false) : null,
    completed: done?.observation?.completed === true,
    closure_outcome: done?.observation?.closure_outcome || null,
    verification: done?.observation?.verification || null,
    disk_oracle: { a: h(aDisk), b: h(bDisk), a_has_external: aDisk.includes('// external edit'), a_has_recovery: aDisk.includes('recovered after external edit'), b_has_recovery: bDisk.includes('// recovered') },
    cross_task_ref: crossTask,
    next_step: rs?.observation?.next_step || null,
    status_bytes: calls[1]?.bytes ?? null, resume_bytes: calls[2]?.bytes ?? null,
  }
}

if (process.env.B03_CHILD) {
  const mode = process.env.B03_CHILD
  const taskId = process.env.B03_TASK || null
  const goal = process.env.B03_GOAL || null
  // 子进程只拿到 workspace/task_id/goal（或仅 workspace+goal），没有任何旧 read_ref/hash。
  childPhase({ taskId, goal, mode }).then(r => {
    process.stdout.write(JSON.stringify(r))
    process.exit(r.ok ? 0 : 1)
  }).catch(e => {
    process.stdout.write(JSON.stringify({ ok: false, error: e.message }))
    process.exit(1)
  })
} else {
  setupFixture()
  const { shared, store, control, read, patch, check, status } = await load()
  // 用真实工具建立任务 A（连续编辑：同文件第二次写 + 第二文件）。
  const mk = (id, goal, extra = {}) => {
    const t = { task_id: id, revision: 1, route: 'change', goal, node: 'edit', lifecycle: 'active', materials: [], operations: [], evidence: [], candidates: [{ file_path: 'src/a.js' }, { file_path: 'src/b.js' }], workspace_dir: WS, goal_revision: 1, ...extra }
    store.putTask(WS, t, { type: 'task_created', task: t })
    return t
  }
  const A = 'task_b03_a'; const B = 'task_b03_b'; const C = 'task_b03_c'
  mk(A, 'B03 recovery: update a.js twice and b.js once')
  mk(B, 'B03 read-only: inspect a.js', { route: 'understand' })
  mk(C, 'B03 incomplete: update b.js without verification')
  const ctx = { getWorkspaceDir: () => WS, codeIndexService: { getFileByPath: () => null, getSymbolByStableId: () => null, initWorkspace: async () => {}, markIndexDirty: () => {} } }
  const patchH = (a) => patch.handle(a, ctx)
  const call = async (name, fn, args) => fn(args)
  const ra1 = await call('read.a1', (a) => read.handle(a, ctx), { workspace_dir: WS, task_id: A, locator: { file_path: 'src/a.js' } })
  const ref1 = ra1?.observation?.read_ref || ra1?.read_ref
  await call('patch.a1', patchH, { workspace_dir: WS, task_id: A, read_ref: ref1, patch: { old_string: 'export const a = 1', new_string: 'export const a = 2' }, dry_run: false })
  const ra2 = await call('read.a2', (a) => read.handle(a, ctx), { workspace_dir: WS, task_id: A, locator: { file_path: 'src/a.js' } })
  const ref2 = ra2?.observation?.read_ref || ra2?.read_ref
  await call('patch.a2', patchH, { workspace_dir: WS, task_id: A, read_ref: ref2, patch: { old_string: 'export const a = 2', new_string: 'export const a = 3' }, dry_run: false })
  const rb1 = await call('read.b1', (a) => read.handle(a, ctx), { workspace_dir: WS, task_id: A, locator: { file_path: 'src/b.js' } })
  const refB = rb1?.observation?.read_ref || rb1?.read_ref
  await call('patch.b1', patchH, { workspace_dir: WS, task_id: A, read_ref: refB, patch: { old_string: 'export const b = 1', new_string: 'export const b = 2' }, dry_run: false })
  // 外部冲突：在任务 A 的最后一次写之后，由任务外进程改同一文件。
  writeFileSync(join(WS, 'src/a.js'), readFileSync(join(WS, 'src/a.js'), 'utf-8') + '// external edit\n')
  // B：只读调查；C：多文件未验证关闭。
  await read.handle({ workspace_dir: WS, task_id: B, locator: { file_path: 'src/a.js' } }, ctx)
  const rc = await read.handle({ workspace_dir: WS, task_id: C, locator: { file_path: 'src/b.js' } }, ctx)
  await patchH({ workspace_dir: WS, task_id: C, read_ref: rc?.observation?.read_ref || rc?.read_ref, patch: { old_string: 'export const b = 2', new_string: 'export const b = 3' }, dry_run: false })

  const child = (env) => new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d.toString() })
    p.stderr.on('data', d => { err += d.toString() })
    p.on('exit', code => {
      let parsed = null
      try { parsed = JSON.parse(out) } catch {}
      resolve({ code, parsed, stdout_bytes: Buffer.byteLength(out), stderr: err.slice(0, 500) })
    })
  })
  const recA = await child({ B03_CHILD: 'recovery', B03_TASK: A })
  const recB = await child({ B03_CHILD: 'readonly', B03_GOAL: 'B03 read-only' })
  // C 需要真实写过才有 incomplete 差异；先用第二个子进程做一次写再关闭。
  const recC = await child({ B03_CHILD: 'incomplete', B03_TASK: C })

  // 默认视图有界性：1/20/100 操作 + 一个大文件，测 status/resume 输出字节/耗时。
  const scale = []
  for (const n of [1, 20, 100]) {
    const id = 'task_b03_scale_' + n
    const ops = Array.from({ length: n }, (_, i) => ({ operation_id: 'op_scale_' + i, kind: 'patch', state: 'succeeded', file: 'src/a.js', result_file_hash: h('x') }))
    const t = { task_id: id, revision: 1, route: 'change', goal: 'B03 scale ' + n, node: 'edit', lifecycle: 'active', materials: [], operations: ops, evidence: [], workspace_dir: WS, goal_revision: 1 }
    store.putTask(WS, t, { type: 'task_created', task: t })
    const t0 = performance.now()
    const s = await control.handle({ workspace_dir: WS, task_id: id, action: 'status' })
    const sMs = Math.round((performance.now() - t0) * 10) / 10
    const r0 = performance.now()
    const r = await control.handle({ workspace_dir: WS, task_id: id, action: 'resume' })
    const rMs = Math.round((performance.now() - r0) * 10) / 10
    scale.push({ ops: n, status_ms: sMs, status_bytes: Buffer.byteLength(JSON.stringify(s)), resume_ms: rMs, resume_bytes: Buffer.byteLength(JSON.stringify(r)), operations_shown: s?.observation?.operations?.length ?? null, operations_truncated: s?.observation?.operations_truncated ?? null })
  }
  const evidence = {
    schema: 'lh-ca-b03-recovery/v1',
    generated_at: new Date().toISOString(),
    context_mode: 'fresh_process_scripted',
    simulation: true,
    note: 'Recovery phase runs in a fresh child process with only workspace/task_id/goal; it has no old read_ref/hash. This is not a real host-model compaction run.',
    workspace: WS,
    state_dir: STATE,
    tasks: { A, B, C },
    phase1: { external_conflict_injected: true, files: { a: h(readFileSync(join(WS, 'src/a.js'), 'utf-8')), b: h(readFileSync(join(WS, 'src/b.js'), 'utf-8')) } },
    phase2: {
      explicit_task: recA.parsed,
      workspace_only: recB.parsed,
      incomplete_close: recC.parsed,
      child_exit: { explicit: recA.code, workspace_only: recB.code, incomplete: recC.code },
    },
    default_view_bounded: scale,
    oracle: {
      a_bytes: statSync(join(WS, 'src/a.js')).size,
      b_bytes: statSync(join(WS, 'src/b.js')).size,
      a: h(readFileSync(join(WS, 'src/a.js'), 'utf-8')),
      b: h(readFileSync(join(WS, 'src/b.js'), 'utf-8')),
    },
    pass: {
      explicit_recovery: recA.parsed?.ok === true,
      workspace_only_selection: recB.parsed?.ok === true,
      incomplete_not_normal: recC.parsed?.ok === true,
      no_cross_task_ref: recA.parsed?.cross_task_ref === false,
      stale_base_not_ready: recA.parsed?.stale_base_observed !== false,
      bounded_default_view: scale.every(x => x.status_bytes < 20000 && x.resume_bytes < 20000),
    },
  }
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify(evidence.pass, null, 2))
  console.log('wrote ' + OUT)
  process.exit(Object.values(evidence.pass).every(Boolean) ? 0 : 1)
}
