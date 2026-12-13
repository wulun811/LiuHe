// test-s2-control.js — S2 控制面（code_control）失败/边界路径
// 覆盖：status/resume 自包含简报、expand 四类 ref、result_stale 检测、cancel（正常/幂等/在途阻断）、
//       switch_route（goal_revision/证据保留）、W4 事件重建、鉴权/参数/revision 错误。
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const TMP = join(os.tmpdir(), 'opencode', 's2-control-test')
try { rmSync(TMP, { recursive: true, force: true }) } catch {}
const WS = join(TMP, 'ws')
mkdirSync(WS, { recursive: true })
process.env.MALONG_STATE_DIR = join(TMP, 'state')
process.env.MALONG_ENTRY_STATE = '1'

let pass = 0, fail = 0
function assert(cond, msg) { if (cond) pass++; else { fail++; console.error('  FAIL:', msg) } }

const shared = await import(pathToFileURL(join(__dirname, '..', 'tools', 'entry-shared.js')).href)
const store = await import(pathToFileURL(join(__dirname, '..', 'tools', 'entry-store.js')).href)
const control = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-code-control', 'handler.js')).href)
const statusMod = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-code-status', 'handler.js')).href)
const snapPath = (id) => join(process.env.MALONG_STATE_DIR, 'entry-tasks', store.wsHash(WS), `${id}.json`)

const F = 'a.txt'
const CONTENT = 'alpha\n'
writeFileSync(join(WS, F), CONTENT)
const h = (s) => `sha256:${shared.sha256Hex(s)}`
const material = { read_ref: 'read_1', locator: { file_path: F }, canonical_path: F, file_version: { hash: h(CONTENT) }, symbol_version: null }
const patchOp = { operation_id: 'op1', kind: 'patch', request_id: null, state: 'succeeded', file: F, result_file_hash: h(CONTENT), result_kind: 'partial' }
const evidence = { evidence_id: 'e1', kind: 'test', result: 'passed', operation_id: 'op1', scope: null, source: 'verify_pipeline', provenance: { via: 'delegate', tool: 'verify_pipeline', stage: 'test' }, goal_revision: 1, depends_on: [{ file: F, hash: h(CONTENT) }], actual: { ran: true, exit_code: 0, duration_ms: 5, command: 'node --test' }, limitations: [] }
function mkTask(id, extra = {}) {
  const t = { task_id: id, revision: 1, route: 'change', goal: 'change alpha', node: 'check', lifecycle: 'active', materials: [material], operations: [patchOp], evidence: [evidence], candidates: [{ file_path: F, name: 'alpha' }], workspace_dir: WS, ...extra }
  shared.putTask(WS, t, { type: 'task_created', task: t })
  return t
}

// ── status / resume（validated 且未陈旧）──
mkTask('t1', { result_kind: 'validated' })
let r = await control.handle({ workspace_dir: WS, task_id: 't1', action: 'status' })
assert(r.ok === true && r.observation.result_stale === false && r.observation.counts.evidence === 1 && r.observation.result_kind === 'validated', 'status 汇总正确')
r = await control.handle({ workspace_dir: WS, task_id: 't1', action: 'resume' })
assert(r.observation.materials.length === 1 && r.observation.latest_operation.operation_id === 'op1' && typeof r.observation.next_step === 'string', 'resume 自包含简报')

// ── 14-B AC03：机械要求满足 → done 空动作 + host_required（交还宿主判断，不冒充业务完成）──
r = await control.handle({ workspace_dir: WS, task_id: 't1', action: 'status' })
assert(r.progress === 'done' && r.mechanical_requirements_met === true && r.goal_judgment === 'host_required', '14-B AC03 control status → done 合同（得 ' + JSON.stringify({ p: r.progress, m: r.mechanical_requirements_met, j: r.goal_judgment }) + '）')
r = await control.handle({ workspace_dir: WS, task_id: 't1', action: 'resume' })
assert(r.progress === 'done' && r.goal_judgment === 'host_required' && /host_required/i.test(r.observation.next_step), '14-B AC03 resume 交还口径（得 ' + (r.observation.next_step || '').slice(0, 80) + '）')
assert(r.allowed_actions.includes('code_read') && !r.allowed_actions.includes('code_patch'), 'validated → 允许 read 不允许写')

// ── expand 四类 ref ──
assert((await control.handle({ workspace_dir: WS, task_id: 't1', action: 'expand', ref: 'e1' })).observation.kind === 'evidence', 'expand evidence')
assert((await control.handle({ workspace_dir: WS, task_id: 't1', action: 'expand', ref: 'op1' })).observation.kind === 'operation', 'expand operation')
assert((await control.handle({ workspace_dir: WS, task_id: 't1', action: 'expand', ref: 'read_1' })).observation.kind === 'material', 'expand material')
assert((await control.handle({ workspace_dir: WS, task_id: 't1', action: 'expand', ref: 'candidates' })).observation.items.length === 1, 'expand candidates')
assert((await control.handle({ workspace_dir: WS, task_id: 't1', action: 'expand', ref: 'nope' })).error === 'unknown_ref', 'expand 未知 ref')
assert((await control.handle({ workspace_dir: WS, task_id: 't1', action: 'expand' })).error === 'missing_parameter', 'expand 缺 ref')

// ── result_stale：文件被外部改动 ──
writeFileSync(join(WS, F), 'alpha changed\n')
r = await control.handle({ workspace_dir: WS, task_id: 't1', action: 'status' })
assert(r.observation.result_stale === true, 'status 检出 result_stale')
r = await control.handle({ workspace_dir: WS, task_id: 't1', action: 'resume' })
assert(r.observation.result_stale === true && r.allowed_actions.includes('code_check'), 'stale → resume 建议 code_check')

// ── result_stale：batch 成功写后外部改动（回归修复：此前只认 patch）──
{
  const cur = readFileSync(join(WS, F), 'utf-8')
  const batchOp = { operation_id: 'opb', kind: 'batch', state: 'succeeded', files: [F], result_hashes: { [F]: h(cur) }, result_kind: 'partial' }
  mkTask('t_batch', { operations: [batchOp], evidence: [] })
  assert((await control.handle({ workspace_dir: WS, task_id: 't_batch', action: 'status' })).observation.result_stale === false, 'batch 与当前一致 → 不 stale')
  writeFileSync(join(WS, F), 'alpha changed again\n')
  assert((await control.handle({ workspace_dir: WS, task_id: 't_batch', action: 'status' })).observation.result_stale === true, 'batch 后文件被改动 → result_stale true（回归修复）')
}

// ── switch_route：goal_revision+1、证据保留 ──
r = await control.handle({ workspace_dir: WS, task_id: 't1', action: 'switch_route', route: 'diagnose' })
assert(r.ok === true && r.observation.route === 'diagnose' && r.observation.goal_revision === 2 && r.observation.evidence_retained === 1, 'switch_route 成功且保留证据')
assert((await control.handle({ workspace_dir: WS, task_id: 't1', action: 'switch_route', route: 'nope' })).error === 'invalid_input', 'switch_route 非法 route')

// ── W4：快照缺失 → 事件重建保留 route/goal_revision ──
rmSync(snapPath('t1'), { force: true })
assert(!existsSync(snapPath('t1')), 'W4 前置：快照已删')
const rebuilt = store.getTask(WS, 't1')
assert(rebuilt && rebuilt.route === 'diagnose' && rebuilt.goal_revision === 2, 'W4 route_changed 重放')

// ── cancel：正常 + 幂等 ──
mkTask('t2', {})
r = await control.handle({ workspace_dir: WS, task_id: 't2', action: 'cancel', reason: 'superseded' })
assert(r.ok === true && r.observation.cancelled === true, 'cancel 正常')
assert(store.getTask(WS, 't2').lifecycle === 'cancelled', 'cancel 持久化 lifecycle')
const r2 = await control.handle({ workspace_dir: WS, task_id: 't2', action: 'cancel' })
assert(r2.observation.cancelled === true && r2.observation.idempotent === true, 'cancel 幂等')
// 第二轮审查：cancel reason 持久化并可查回
assert(store.getTask(WS, 't2').cancel_reason === 'superseded', 'cancel reason 持久化到 task')
assert((await control.handle({ workspace_dir: WS, task_id: 't2', action: 'status' })).observation.cancel_reason === 'superseded', 'status 透出 cancel_reason')

// ── cancel：在途 prepared → 不提前确认（§7.2）──
mkTask('t3', { operations: [{ operation_id: 'op_p', kind: 'patch', state: 'prepared', file: F, request_id: 'rq', payload_hash: 'sha256:x' }], result_kind: 'partial' })
r = await control.handle({ workspace_dir: WS, task_id: 't3', action: 'cancel' })
assert(r.observation.cancelled === false && r.observation.ambiguous === true && r.observation.blocked_by.length === 1, '在途 → cancel 不确认')
assert(store.getTask(WS, 't3').lifecycle === 'active', '在途 cancel 不改 lifecycle')

// ── cancel：indeterminate 无活 writer → 收口 abandoned 并放行（第二轮审查，解死锁）──
mkTask('t3b', { operations: [{ operation_id: 'op_i', kind: 'patch', state: 'indeterminate', file: F, request_id: 'rq2', payload_hash: 'sha256:y' }], result_kind: 'partial' })
r = await control.handle({ workspace_dir: WS, task_id: 't3b', action: 'cancel', reason: 'abandon it' })
assert(r.observation.cancelled === true && (r.observation.abandoned_operations || []).includes('op_i'), 'indeterminate → cancel 放行并标 abandoned')
const t3b = store.getTask(WS, 't3b')
assert(t3b.lifecycle === 'cancelled' && t3b.operations.find(o => o.operation_id === 'op_i')?.state === 'abandoned', 'indeterminate op 持久化为 abandoned')
assert((await control.handle({ workspace_dir: WS, task_id: 't3b', action: 'status' })).observation.pending_operations.length === 0, 'abandoned 后不再 pending')

// ── switch_route 后旧 validated 失效（第二轮审查）──
mkTask('t_val', { result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1, operations: [], evidence: [] })
assert((await control.handle({ workspace_dir: WS, task_id: 't_val', action: 'status' })).observation.result_stale === false, 'switch 前 validated 不 stale（前置）')
await control.handle({ workspace_dir: WS, task_id: 't_val', action: 'switch_route', route: 'diagnose' })
assert((await control.handle({ workspace_dir: WS, task_id: 't_val', action: 'status' })).observation.result_stale === true, 'switch_route 后旧 validated → result_stale true')
r = await control.handle({ workspace_dir: WS, task_id: 't_val', action: 'resume' })
assert(r.allowed_actions.includes('code_check') && /re-run code_check/.test(r.observation.next_step), 'switch 后 resume 建议重新验证')

// ── 13-B：有效状态统一——stale validated 不先进完成分支 + reason 区分 + review audit 引导 ──
{
  writeFileSync(join(WS, F), 'alpha drift 13b\n')
  mkTask('t_13b_file', { result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1, operations: [patchOp], evidence: [] })
  let st = await statusMod.handle({ workspace_dir: WS, task_id: 't_13b_file' })
  assert(st.observation.result_stale === true && st.observation.stale_reason === 'file_change', '13-B 文件变化 reason=file_change（得 ' + st.observation.stale_reason + '）')
  assert(st.next_action.tool === 'code_check' && /Files changed/.test(st.next_action.note), '13-B stale validated → next_action=code_check（得 ' + JSON.stringify(st.next_action.tool) + '）')

  st = await statusMod.handle({ workspace_dir: WS, task_id: 't_val' })
  assert(st.observation.stale_reason === 'goal_change' && st.next_action.tool === 'code_check' && st.next_action.note.includes('Goal/route changed'), '13-B goal 漂移 reason=goal_change + next_action=code_check（得 ' + JSON.stringify({ r: st.observation.stale_reason, t: st.next_action.tool }) + '）')
  r = await control.handle({ workspace_dir: WS, task_id: 't_val', action: 'resume' })
  assert(r.observation.next_step.includes('Goal/route changed') && !r.observation.next_step.includes('Target changed'), '13-B resume 区分目标变化文案（得 ' + r.observation.next_step.slice(0, 40) + '）')

  mkTask('t_13b_review', { route: 'review', result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1, operations: [], evidence: [] })
  st = await statusMod.handle({ workspace_dir: WS, task_id: 't_13b_review' })
  assert(st.next_action.tool === 'code_audit' && /audit-driven/.test(st.next_action.note), '13-B review validated 无 audit → next_action=code_audit')
  const auditEv = { evidence_id: 'ea1', kind: 'audit:code_review', result: 'findings', depends_on: [] }
  mkTask('t_13b_review2', { route: 'review', result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1, operations: [], evidence: [auditEv] })
  st = await statusMod.handle({ workspace_dir: WS, task_id: 't_13b_review2' })
  assert(st.next_action.tool === 'code_status' && st.next_action.awaiting_decision === true, '13-B/13-C review 已 audit → next_action=code_status + awaiting_decision（得 ' + st.next_action.tool + '）')

  mkTask('t_13b_pending', { result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1, operations: [{ operation_id: 'op_ind', kind: 'patch', state: 'indeterminate', file: F }], evidence: [] })
  st = await statusMod.handle({ workspace_dir: WS, task_id: 't_13b_pending' })
  assert(st.observation.stale_reason === 'pending_work', '13-B indeterminate → pending_work（得 ' + st.observation.stale_reason + '）')
  assert(st.next_action.tool === 'code_read' && st.next_action.progress === 'indeterminate', '14-A/N2 indeterminate → 具体核查动作（读受影响文件，不再 status/waiting 自指）（得 ' + JSON.stringify({ t: st.next_action.tool, p: st.next_action.progress }) + '）')
  assert(st.next_action.args?.locator?.file_path === F && st.next_action.effect_judgment === 'host_required', '14-A/N2 核查动作指向已知受影响文件 + 交还宿主判断（得 ' + JSON.stringify(st.next_action) + '）')
  assert(/UNCONFIRMED|stopped ≠ rolled back/i.test(st.next_action.note), '14-A/N2 note 先核对且不把停止当回滚（得 ' + st.next_action.note + '）')

  // 14-A AC30：审查证据适用性——旧 revision/未运行/依赖漂移不得当「已完成审查」
  const auditEv14 = (over = {}) => ({ evidence_id: 'ea14', kind: 'audit:code_review', result: 'passed', goal_revision: 1, depends_on: [], ...over })
  mkTask('t_14a_goal', { route: 'review', goal_revision: 2, operations: [], evidence: [auditEv14()] })
  st = await statusMod.handle({ workspace_dir: WS, task_id: 't_14a_goal' })
  assert(st.next_action.tool === 'code_audit' && /does not apply/.test(st.next_action.note), '14-A AC30 旧 revision audit 不适用新目标（得 ' + JSON.stringify({ t: st.next_action.tool, n: (st.next_action.note || '').slice(0, 40) }) + '）')
  mkTask('t_14a_skip', { route: 'review', goal_revision: 1, operations: [], evidence: [auditEv14({ result: 'skipped' })] })
  st = await statusMod.handle({ workspace_dir: WS, task_id: 't_14a_skip' })
  assert(st.next_action.tool === 'code_audit' && /does not apply/.test(st.next_action.note), '14-A AC30 skipped audit 不算审查完成')
  mkTask('t_14a_drift', { route: 'review', goal_revision: 1, operations: [], evidence: [auditEv14({ depends_on: [{ file: F, hash: 'sha256:deadbeef' }] })] })
  st = await statusMod.handle({ workspace_dir: WS, task_id: 't_14a_drift' })
  assert(st.next_action.tool === 'code_audit' && /does not apply/.test(st.next_action.note), '14-A AC30 依赖漂移 audit 不适用（得 ' + st.next_action.tool + '）')
}

// ── 14-A AC31：在途优先（live job / 运行中 op）——不得被「完成」覆盖，确认停止后恢复常规出口 ──
{
  const { startJob, cancelJob } = await import(pathToFileURL(join(__dirname, '..', 'workflow', 'jobs.js')).href)
  mkTask('t_14a_job', { result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1, operations: [], evidence: [] })
  const job = startJob({ workspaceDir: WS, task_id: 't_14a_job', kind: 'check', run: ({ signal }) => new Promise(res => { signal.addEventListener('abort', () => res({ ok: false, cancelled: true })); setTimeout(() => res({ ok: true }), 8000) }) })
  let stj = await statusMod.handle({ workspace_dir: WS, task_id: 't_14a_job' })
  assert(stj.next_action.tool === 'code_control' && stj.next_action.progress === 'waiting' && stj.next_action.args?.job_id === job.job_id, '14-A AC31 运行中 job → waiting + job 身份可见（得 ' + JSON.stringify(stj.next_action || null) + '）')
  assert(/do not start a second run/.test(stj.next_action.note), '14-A AC31 waiting note 防二次运行')
  const cj = await cancelJob(WS, job.job_id, { waitMs: 3000 })
  assert(cj.cancelled === true, '14-A AC31 前置：cancel 确认停止（得 ' + JSON.stringify(cj) + '）')
  stj = await statusMod.handle({ workspace_dir: WS, task_id: 't_14a_job' })
  assert(stj.next_action === null && stj.progress === 'done' && stj.goal_judgment === 'host_required', '14-A/14-B 停止后 → done 空动作（得 ' + JSON.stringify({ na: stj.next_action, p: stj.progress }) + '）')
  mkTask('t_14a_op', { result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1, operations: [{ operation_id: 'op_run', kind: 'check', state: 'running' }], evidence: [] })
  const stOp = await statusMod.handle({ workspace_dir: WS, task_id: 't_14a_op' })
  assert(stOp.next_action.tool === 'code_control' && stOp.next_action.progress === 'waiting', '14-A AC31 运行中 operation → waiting（得 ' + JSON.stringify({ t: stOp.next_action.tool, p: stOp.next_action.progress }) + '）')
}

// ── B04 complete：显式关闭、不冒充验证、pending 阻断、终态拒绝、幂等 ──
{
  mkTask('t_done', { operations: [], evidence: [], result_kind: 'analysis_only' })
  r = await control.handle({ workspace_dir: WS, task_id: 't_done', action: 'complete', reason: 'investigation done' })
  assert(r.ok === true && r.observation.completed === true && r.observation.lifecycle === 'completed', 'complete 正常关闭（得 ' + JSON.stringify(r.observation || r.error) + '）')
  assert(r.observation.verification === 'not_applicable', '只读任务 complete verification=not_applicable（得 ' + r.observation.verification + '）')
  const tDone = store.getTask(WS, 't_done')
  assert(tDone.lifecycle === 'completed' && tDone.completed_at && tDone.completion?.verification === 'not_applicable', 'complete 持久化 lifecycle/completed_at/completion')
  const revDone = tDone.revision
  const rDone2 = await control.handle({ workspace_dir: WS, task_id: 't_done', action: 'complete' })
  assert(rDone2.observation.completed === true && rDone2.observation.idempotent === true, 'complete 幂等（得 ' + JSON.stringify(rDone2.observation) + '）')
  assert(store.getTask(WS, 't_done').revision === revDone, 'complete 幂等不重复写 revision')

  // Q4：写任务没有当前验证 → 正常 complete 拒绝；不得把 unverified 当正常完成。
  mkTask('t_partial', { operations: [patchOp], evidence: [], result_kind: 'partial' })
  r = await control.handle({ workspace_dir: WS, task_id: 't_partial', action: 'complete' })
  assert(r.observation.closed === false && r.observation.completed === false && r.observation.closure_outcome === 'blocked', '写任务未验证 → 正常 complete 拒绝（得 ' + JSON.stringify(r.observation) + '）')
  assert(r.observation.verification === 'unverified' && r.observation.unresolved.includes('behavior_test'), '拒绝回执保留 unverified/unresolved=behavior_test（得 ' + JSON.stringify(r.observation) + '）')
  assert(store.getTask(WS, 't_partial').lifecycle === 'active', '正常 complete 被拒后 lifecycle 仍 active')
  assert(!/tests passed/i.test(r.observation.summary || '') || /NOT a normal completion|does not mean tests passed/.test(r.observation.summary || ''), 'complete 摘要不得冒充测试通过（得 ' + r.observation.summary + '）')
  // 显式 incomplete 关闭：lifecycle=completed，但 completed=false / closure_outcome=incomplete / unresolved 保留。
  r = await control.handle({ workspace_dir: WS, task_id: 't_partial', action: 'complete', closure_mode: 'incomplete' })
  assert(r.error === 'missing_parameter', 'incomplete close 缺 reason → missing_parameter（得 ' + JSON.stringify(r.error) + '）')
  r = await control.handle({ workspace_dir: WS, task_id: 't_partial', action: 'complete', closure_mode: 'incomplete', reason: 'leave unverified for handoff' })
  assert(r.ok === true && r.observation.closed === true && r.observation.completed === false, 'incomplete close 成功但不冒充正常完成（得 ' + JSON.stringify(r.observation) + '）')
  assert(r.observation.closure_outcome === 'incomplete' && r.observation.verification === 'unverified' && r.observation.unresolved.includes('behavior_test'), 'incomplete close 明确 closure_outcome/verification/unresolved')
  const tPartial = store.getTask(WS, 't_partial')
  assert(tPartial.lifecycle === 'completed' && tPartial.completion?.closure_outcome === 'incomplete' && tPartial.completion?.verification === 'unverified', 'incomplete close 持久化 closure_outcome/verification')
  const revPartial = tPartial.revision
  const rPartial2 = await control.handle({ workspace_dir: WS, task_id: 't_partial', action: 'complete' })
  assert(rPartial2.observation.idempotent === true && rPartial2.observation.completed === false && rPartial2.observation.closure_outcome === 'incomplete', 'incomplete close 幂等且不翻成正常完成')
  assert(store.getTask(WS, 't_partial').revision === revPartial, 'incomplete close 幂等不重复写 revision')
  // Q4 消费者一致：completed 的 resume 不得再说「Selected checks passed」或推荐写。
  r = await control.handle({ workspace_dir: WS, task_id: 't_done', action: 'resume' })
  assert(!r.allowed_actions.includes('code_patch') && /completed normally/i.test(r.observation.next_step || ''), 'completed resume 只读且明确正常关闭（得 ' + JSON.stringify({ a: r.allowed_actions, n: r.observation.next_step }) + '）')
  r = await control.handle({ workspace_dir: WS, task_id: 't_partial', action: 'resume' })
  assert(!r.allowed_actions.includes('code_patch') && /INCOMPLETE/.test(r.observation.next_step || ''), 'incomplete resume 明确 INCOMPLETE 且不推荐写（得 ' + JSON.stringify({ a: r.allowed_actions, n: r.observation.next_step }) + '）')
  r = await control.handle({ workspace_dir: WS, task_id: 't_done', action: 'cancel' })
  assert(r.error === 'task_terminal', 'completed 不允许 cancel 改写（得 ' + JSON.stringify(r.error) + '）')
  r = await control.handle({ workspace_dir: WS, task_id: 't_done', action: 'switch_route', route: 'review' })
  assert(r.error === 'task_terminal', 'completed 不允许 switch_route（得 ' + JSON.stringify(r.error) + '）')

  // 工具参数不能自授豁免
  mkTask('t_waive', { operations: [patchOp], evidence: [], result_kind: 'partial' })
  r = await control.handle({ workspace_dir: WS, task_id: 't_waive', action: 'complete', force: true })
  assert(r.error === 'invalid_input' && /cannot be waived/.test(r.message || ''), 'force 参数不得豁免验证（得 ' + JSON.stringify(r) + '）')
  assert(store.getTask(WS, 't_waive').lifecycle === 'active', '豁免尝试不改 lifecycle')

  // B04-R4：当前 revision 的适用证据 → 正常关闭（verification=validated）。
  const currentHash = h(readFileSync(join(WS, F), 'utf-8'))
  const patchOpNow = { ...patchOp, result_file_hash: currentHash }
  // V1：只有当前 goal_revision、且 depends_on 覆盖全部写入文件的 verify_pipeline 证据才算数。
  const normalEvidence = { ...evidence, depends_on: [{ file: F, hash: currentHash }] }
  mkTask('t_normal', { result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1, operations: [patchOpNow], evidence: [normalEvidence] })
  r = await control.handle({ workspace_dir: WS, task_id: 't_normal', action: 'complete' })
  assert(r.observation.completed === true && r.observation.closure_outcome === 'normal' && r.observation.verification === 'validated', '当前 validated 证据 → 正常关闭（得 ' + JSON.stringify(r.observation) + '）')
  assert(Array.isArray(r.observation.verification_kinds) && r.observation.verification_kinds.includes('test'), '正常关闭带 verification_kinds=test')

  // B04-R1：live job 单独阻断；indeterminate 效果单独阻断。
  mkTask('t_livejob', { operations: [], evidence: [], result_kind: 'analysis_only' })
  const jobs = await import(pathToFileURL(join(__dirname, '..', 'workflow', 'jobs.js')).href)
  const live = jobs.startJob({ workspaceDir: WS, task_id: 't_livejob', kind: 'check', run: ({ signal }) => new Promise(res => { signal.addEventListener('abort', () => res({ ok: false, cancelled: true })); setTimeout(() => res({ ok: true }), 8000) }) })
  r = await control.handle({ workspace_dir: WS, task_id: 't_livejob', action: 'complete' })
  assert(r.observation.closed === false && (r.observation.pending_jobs || []).length === 1, 'live job 阻断 complete（得 ' + JSON.stringify(r.observation) + '）')
  assert(store.getTask(WS, 't_livejob').lifecycle === 'active', 'live job 阻断不改 lifecycle')
  await jobs.cancelJob(WS, live.job_id)

  mkTask('t_effect_unknown', { operations: [{ operation_id: 'op_i2', kind: 'patch', state: 'indeterminate', file: F, request_id: 'rq_i2' }], evidence: [], result_kind: 'partial' })
  r = await control.handle({ workspace_dir: WS, task_id: 't_effect_unknown', action: 'complete' })
  assert(r.observation.closed === false && r.observation.effect_unknown === true, '未知写入效果阻断 complete（得 ' + JSON.stringify(r.observation) + '）')
  assert(store.getTask(WS, 't_effect_unknown').lifecycle === 'active', '未知效果阻断不改 lifecycle')

  // B04-R3：CAS/revision 失败不得返回 completed。
  mkTask('t_cas', { operations: [], evidence: [], result_kind: 'analysis_only' })
  r = await control.handle({ workspace_dir: WS, task_id: 't_cas', action: 'complete', expected_state_revision: 99 })
  assert(r.error === 'revision_conflict', 'complete revision 冲突 → revision_conflict（得 ' + JSON.stringify(r.error) + '）')
  assert(store.getTask(WS, 't_cas').lifecycle === 'active', 'CAS 失败不虚报 completed')

  // B04-R2：complete 与新写登记共享同一个 CAS 域，只能一个赢。
  mkTask('t_race', { operations: [], evidence: [], result_kind: 'analysis_only' })
  const raceBase = store.getTask(WS, 't_race')
  const completePromise = control.handle({ workspace_dir: WS, task_id: 't_race', action: 'complete', expected_state_revision: raceBase.revision })
  const writeCas = store.updateTaskCas(WS, 't_race', raceBase.revision, (t) => {
    t.operations = [...(t.operations || []), { operation_id: 'op_race', kind: 'patch', state: 'running', file: F }]
    return { type: 'operation', data: { operation: { operation_id: 'op_race', kind: 'patch', state: 'running', file: F } } }
  })
  const raceComplete = await completePromise
  const winners = [writeCas.ok === true, raceComplete.ok === true].filter(Boolean).length
  assert(winners === 1, 'complete 与写登记只能一个成功（得 ' + JSON.stringify({ write: writeCas.ok, complete: raceComplete.ok }) + '）')
  if (writeCas.ok) assert(raceComplete.error === 'revision_conflict', '写登记先提交 → complete 必须拒绝')
  else assert(store.getTask(WS, 't_race').lifecycle === 'completed', 'complete 先提交 → 写登记必须被 CAS 拒绝')

  // B04-R7/R9/R10：incomplete close 后写入拒绝、重复关闭幂等、恢复资产保留、旧消费者不误报正常完成。
  mkTask('t_closed_assets', { operations: [patchOp], evidence: [], result_kind: 'partial' })
  const beforeAssets = store.getTask(WS, 't_closed_assets')
  r = await control.handle({ workspace_dir: WS, task_id: 't_closed_assets', action: 'complete', closure_mode: 'incomplete', reason: 'handoff without verification' })
  assert(r.observation.completed === false && r.observation.normally_completed === false && /INCOMPLETE/.test(r.observation.summary || ''), 'B04-R10：incomplete close 不冒充正常完成')
  const closedAssets = store.getTask(WS, 't_closed_assets')
  assert(closedAssets.lifecycle === 'completed' && closedAssets.completion?.closure_outcome === 'incomplete', 'B04-R10：持久化 incomplete，不暗改 completed 历史语义')
  assert(closedAssets.materials.length === beforeAssets.materials.length && closedAssets.evidence.length === beforeAssets.evidence.length && closedAssets.operations.length === beforeAssets.operations.length, 'B04-R9：关闭不删恢复资产/旧材料')
  const guard = shared.assertTaskWritable(closedAssets)
  assert(guard && guard.error === 'task_terminal', 'B04-R7：关闭后新写入被拒绝（得 ' + JSON.stringify(guard && guard.error) + '）')
  const closedRev = closedAssets.revision
  r = await control.handle({ workspace_dir: WS, task_id: 't_closed_assets', action: 'complete' })
  assert(r.observation.idempotent === true && r.observation.completed === false && r.observation.closure_outcome === 'incomplete', 'B04-R7：重复关闭幂等且保持 incomplete')
  assert(store.getTask(WS, 't_closed_assets').revision === closedRev, 'B04-R7：重复关闭不重复写 revision')

  mkTask('t_pending_c', { operations: [{ operation_id: 'op_pc', kind: 'patch', state: 'prepared', file: F }], evidence: [], result_kind: 'partial' })
  r = await control.handle({ workspace_dir: WS, task_id: 't_pending_c', action: 'complete' })
  assert(r.observation.completed === false && r.observation.blocked_by.length === 1, 'pending op 阻断 complete（得 ' + JSON.stringify(r.observation) + '）')
  assert(store.getTask(WS, 't_pending_c').lifecycle === 'active', 'pending 阻断不改 lifecycle')

  mkTask('t_cancelled_c', { operations: [], evidence: [] })
  await control.handle({ workspace_dir: WS, task_id: 't_cancelled_c', action: 'cancel' })
  r = await control.handle({ workspace_dir: WS, task_id: 't_cancelled_c', action: 'complete' })
  assert(r.error === 'task_terminal', 'cancelled → complete 拒绝 task_terminal（得 ' + JSON.stringify(r.error) + '）')

  writeFileSync(join(WS, F), 'alpha drift after validation\n')
  mkTask('t_stale_c', { result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1, operations: [patchOp], evidence: [] })
  r = await control.handle({ workspace_dir: WS, task_id: 't_stale_c', action: 'complete' })
  assert(r.observation.closed === false && r.observation.verification === 'unverified', 'stale validated 不得正常 complete（得 ' + JSON.stringify(r.observation) + '）')
  r = await control.handle({ workspace_dir: WS, task_id: 't_stale_c', action: 'complete', closure_mode: 'incomplete', reason: 'stale evidence; handoff' })
  assert(r.observation.closure_outcome === 'incomplete' && r.observation.verification === 'unverified', 'stale validated 只能 incomplete close，不得标 validated')
  assert(store.getTask(WS, 't_stale_c').completion?.result_stale === true, 'stale completion 留痕 result_stale')
}

// ── 参数/鉴权/revision 错误 ──
assert((await control.handle({ workspace_dir: WS, task_id: 't1', action: 'bogus' })).error === 'invalid_input', '未知 action')
assert((await control.handle({ workspace_dir: WS, task_id: 'ghost', action: 'status' })).error === 'task_not_found', '未知 task')
assert((await control.handle({ workspace_dir: join(TMP, 'other'), task_id: 't1', action: 'status' })).error === 'invalid_input', 'workspace 不存在')
assert((await control.handle({ workspace_dir: WS, task_id: 't1', action: 'switch_route', route: 'review', expected_state_revision: 99 })).error === 'revision_conflict', 'revision 冲突')

// ── DSH 体检 P3：cancel→reopen 后 abandoned 效果不得把任务锁死 ──
// 正常关闭仍拒；incomplete + reason 放行并把未决效果记入 completion（不冒充正常完成）；无 reason 仍拒。
{
  mkTask('t_dead', { operations: [{ operation_id: 'op_ab', kind: 'patch', state: 'indeterminate', file: F, request_id: 'rq-ab', payload_hash: 'sha256:z' }], result_kind: 'partial' })
  const c1 = await control.handle({ workspace_dir: WS, task_id: 't_dead', action: 'cancel', reason: 'probe' })
  assert(c1.ok === true, 'complete 死局探针：cancel 放行（得 ' + JSON.stringify(c1.ok) + '）')
  const c2 = await control.handle({ workspace_dir: WS, task_id: 't_dead', action: 'reopen', reason: 'probe' })
  assert(c2.ok === true, 'complete 死局探针：reopen 成功（得 ' + JSON.stringify(c2.ok) + '）')
  const n1 = await control.handle({ workspace_dir: WS, task_id: 't_dead', action: 'complete' })
  assert(n1.observation?.closed === false && n1.observation?.closure_outcome === 'blocked', 'complete 死局：正常关闭仍被未决效果挡（得 ' + JSON.stringify(n1.observation?.closure_outcome) + '）')
  assert(n1.next_action?.args?.closure_mode === 'incomplete', 'complete 死局：被挡回执须点名 incomplete 出口（得 ' + JSON.stringify(n1.next_action || null) + '）')
  const n2 = await control.handle({ workspace_dir: WS, task_id: 't_dead', action: 'complete', closure_mode: 'incomplete' })
  assert(n2.ok === false && (n2.error === 'missing_parameter' || n2.code === 'missing_parameter'), 'complete 死局：incomplete 无 reason 仍拒（得 ' + JSON.stringify(n2.error || n2.code) + '）')
  const n3 = await control.handle({ workspace_dir: WS, task_id: 't_dead', action: 'complete', closure_mode: 'incomplete', reason: 'effects unverified after cancel probe' })
  assert(n3.ok === true && n3.observation?.closed === true && n3.observation?.closure_outcome === 'incomplete', 'complete 死局：incomplete + reason 放行且 outcome=incomplete（得 ok=' + JSON.stringify(n3.ok) + ' outcome=' + JSON.stringify(n3.observation?.closure_outcome) + '）')
  const tDead = store.getTask(WS, 't_dead')
  assert(tDead?.completion?.unresolved?.includes('effect_review_unresolved'), 'complete 死局：completion.unresolved 记 effect_review_unresolved（得 ' + JSON.stringify(tDead?.completion?.unresolved) + '）')
  assert((tDead?.completion?.unresolved_effects?.pending_operations || []).some(o => o.operation_id === 'op_ab') || (tDead?.completion?.unresolved_effects?.effect_review || []).some(o => o.operation_id === 'op_ab'), 'complete 死局：unresolved_effects 点名 op_ab（pending 或 effect_review）（得 ' + JSON.stringify(tDead?.completion?.unresolved_effects || null) + '）')
}

// Tier3：code_status 对不存在工作区返回 invalid_input（不得假装 0 任务空项目）
{
  const statusMod = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-code-status', 'handler.js')).href)
  const bad = await statusMod.handle({ workspace_dir: '/nonexistent-tier3-ws' })
  assert(bad && bad.ok === false && (bad.error === 'invalid_input' || bad.code === 'invalid_input'), 'Tier3 code_status 不存在工作区 → invalid_input（得 ' + JSON.stringify(bad && (bad.error || bad.code)) + '）')
}

console.log(`\n=== test-s2-control: ${pass} passed, ${fail} failed ===`)
process.exit(fail > 0 ? 1 : 0)