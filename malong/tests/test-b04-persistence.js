// test-b04-persistence.js — LH-CA-01 v1.2 B04 最终安全门
// 覆盖 F1-F7（事件/快照失败、崩溃窗口、CAS 竞争、未知效果、TTL/重启）
// 与 V1-V4（验证义务范围/旧输入/失败 B/旧消费者/模型自报与 force 豁免）。
// 全部使用独立临时 workspace + stateDir；失败注入只在测试进程内开启，不碰生产。
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const TMP = join(os.tmpdir(), 'opencode', 'b04-persistence-test')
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
const readMod = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-code-read', 'handler.js')).href)
const snapPath = (id) => join(process.env.MALONG_STATE_DIR, 'entry-tasks', store.wsHash(WS), id + '.json')
const evPath = (id) => join(process.env.MALONG_STATE_DIR, 'entry-tasks', store.wsHash(WS), id + '.events.jsonl')
const h = (s) => 'sha256:' + shared.sha256Hex(s)
const F = 'src/a.js'
const G = 'src/b.js'
mkdirSync(join(WS, 'src'), { recursive: true })
function putFile(rel, content) { writeFileSync(join(WS, rel), content); return h(content) }
const A_HASH = putFile(F, 'export const a = 1\n')
const B_HASH = putFile(G, 'export const b = 1\n')

function testEvidence(id, file, hash, over = {}) {
  return {
    evidence_id: id,
    kind: 'test',
    result: 'passed',
    source: 'verify_pipeline',
    provenance: { via: 'delegate', tool: 'verify_pipeline', stage: 'test' },
    goal_revision: 1,
    depends_on: [{ file, hash }],
    actual: { ran: true, exit_code: 0, duration_ms: 1, command: 'node --test' },
    limitations: [],
    ...over,
  }
}
function patchOp(id, file, hash, over = {}) {
  return { operation_id: id, kind: 'patch', request_id: null, state: 'succeeded', file, result_file_hash: hash, result_kind: 'partial', ...over }
}
function batchOp(id, files, hashes, over = {}) {
  return { operation_id: id, kind: 'batch', request_id: null, state: 'succeeded', files, result_hashes: hashes, result_kind: 'partial', ...over }
}
function mkTask(id, extra = {}) {
  const t = {
    task_id: id, revision: 1, route: 'change', goal: 'b04 test', node: 'edit', lifecycle: 'active',
    materials: [], operations: [], evidence: [], workspace_dir: WS, ...extra,
  }
  store.putTask(WS, t, { type: 'task_created', task: t })
  return t
}
function events(id) { return store.readEvents(WS, id) }
function lifecycleEvents(id, lc) { return events(id).filter(e => e.type === 'lifecycle' && e.lifecycle === lc) }
function ageFiles(id) {
  const old = Date.now() / 1000 - 48 * 3600
  for (const p of [snapPath(id), evPath(id)]) {
    try { if (existsSync(p)) utimesSync(p, old, old) } catch {}
  }
}
async function close(id, extra = {}) {
  return control.handle({ workspace_dir: WS, task_id: id, action: 'complete', ...extra })
}

// ── F1：完成事件写入前失败（EIO）→ 不得报完成；重启仍 active；恢复资产在 ──
{
  const t = mkTask('f1', { operations: [], evidence: [], result_kind: 'analysis_only', materials: [{ read_ref: 'read_1', locator: { file_path: F }, canonical_path: F, file_version: { hash: A_HASH } }] })
  const before = store.getTask(WS, 'f1')
  process.env.MALONG_TEST_TASK_EVENT_FAIL = '1'
  let r
  try { r = await close('f1') } finally { delete process.env.MALONG_TEST_TASK_EVENT_FAIL }
  assert(r.error === 'persistence_failed' && r.event_committed === false, 'F1 事件写失败 → persistence_failed（得 ' + JSON.stringify(r) + '）')
  const after = store.getTask(WS, 'f1')
  assert(after.lifecycle === 'active' && after.revision === before.revision, 'F1 重启状态仍 active、revision 未变')
  assert(lifecycleEvents('f1', 'completed').length === 0, 'F1 事件日志没有 completed')
  assert(after.materials.length === 1 && after.materials[0].read_ref === 'read_1', 'F1 恢复资产保留')
  assert(t.task_id === 'f1', 'F1 setup')
}

// ── F2：事件已提交、快照未落盘 → 事件权威；不虚报回滚/完成；重建保留 incomplete ──
{
  mkTask('f2', { operations: [patchOp('op_f2', F, A_HASH)], evidence: [], result_kind: 'partial' })
  process.env.MALONG_TEST_TASK_SNAPSHOT_FAIL = '1'
  let r
  try { r = await close('f2', { closure_mode: 'incomplete', reason: 'snapshot failure window' }) } finally { delete process.env.MALONG_TEST_TASK_SNAPSHOT_FAIL }
  assert(r.ok === true && r.observation.persistence?.snapshot === 'failed' && r.observation.persistence?.event === 'committed', 'F2 回执区分 event committed / snapshot failed（得 ' + JSON.stringify(r.observation && r.observation.persistence) + '）')
  assert(r.observation.completed === false && r.observation.closure_outcome === 'incomplete', 'F2 incomplete 不虚报正常完成')
  const rebuilt = store.getTask(WS, 'f2')
  assert(rebuilt.lifecycle === 'completed' && rebuilt.completion?.closure_outcome === 'incomplete' && rebuilt.completion?.unresolved.includes('behavior_test'), 'F2 事件重建保留 closure/unresolved（得 ' + JSON.stringify(rebuilt.completion) + '）')
  assert(lifecycleEvents('f2', 'completed').length === 1, 'F2 没有双终态事件')
  const rev = rebuilt.revision
  const r2 = await close('f2')
  assert(r2.observation.idempotent === true && store.getTask(WS, 'f2').revision === rev && lifecycleEvents('f2', 'completed').length === 1, 'F2 重试幂等、不重复事件')
}

// ── F3：快照临时文件/rename 失败（目标路径被目录占用）→ 原状态或可恢复新状态 ──
{
  mkTask('f3', { operations: [patchOp('op_f3', F, A_HASH)], evidence: [], result_kind: 'partial', materials: [{ read_ref: 'read_1', locator: { file_path: F }, canonical_path: F, file_version: { hash: A_HASH } }] })
  const sp = snapPath('f3')
  rmSync(sp, { force: true })
  mkdirSync(sp, { recursive: true })
  writeFileSync(join(sp, 'block'), 'x')
  const r = await close('f3', { closure_mode: 'incomplete', reason: 'snapshot rename failure' })
  assert(r.ok === true && r.observation.persistence?.snapshot === 'failed', 'F3 rename 失败 → 明确 snapshot failed（得 ' + JSON.stringify(r.observation && r.observation.persistence) + '）')
  assert(r.observation.completed === false && r.observation.closure_outcome === 'incomplete', 'F3 不产生不可解释的成功')
  const mid = store.getTask(WS, 'f3')
  assert(mid && mid.lifecycle === 'completed' && mid.completion?.closure_outcome === 'incomplete', 'F3 事件仍可重建')
  assert(mid.materials.length === 1, 'F3 重建不删材料')
  rmSync(sp, { recursive: true, force: true })
  const repaired = store.getTask(WS, 'f3')
  assert(repaired.lifecycle === 'completed' && repaired.completion?.closure_outcome === 'incomplete' && repaired.materials.length === 1, 'F3 修复后状态/材料保持')
}

// ── F4：权威提交后、响应前进程被杀 → 重启返回真实状态；重试幂等不重复事件 ──
{
  mkTask('f4', { operations: [], evidence: [], result_kind: 'analysis_only' })
  const script = [
    "import { pathToFileURL } from 'node:url'",
    "const { handle } = await import(pathToFileURL(process.env.CONTROL).href)",
    "await handle({ workspace_dir: process.env.WS, task_id: process.env.TASK, action: 'complete' })",
  ].join(';')
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      MALONG_STATE_DIR: process.env.MALONG_STATE_DIR,
      MALONG_TEST_KILL_AFTER_TASK_EVENT: '1',
      CONTROL: join(__dirname, '..', 'tools', 'tool-code-control', 'handler.js'),
      WS,
      TASK: 'f4',
    },
    encoding: 'utf-8',
    timeout: 30000,
  })
  assert(res.signal === 'SIGKILL' || (res.status !== 0 && res.status !== null), 'F4 子进程在事件提交后被终止（signal=' + String(res.signal) + ', status=' + String(res.status) + '）')
  const after = store.getTask(WS, 'f4')
  assert(after.lifecycle === 'completed' && after.completion?.closure_outcome === 'normal', 'F4 重启查询返回真实持久状态（得 ' + JSON.stringify({ lc: after.lifecycle, co: after.completion && after.completion.closure_outcome }) + '）')
  const rev = after.revision
  const r = await close('f4')
  assert(r.observation.idempotent === true && store.getTask(WS, 'f4').revision === rev, 'F4 重试同一关闭幂等、不重复写 revision')
  assert(lifecycleEvents('f4', 'completed').length === 1, 'F4 不重复事件')
}

// ── F5：complete 与写登记竞争，两种顺序都只有一个赢家 ──
{
  const base = mkTask('f5a', { operations: [], evidence: [], result_kind: 'analysis_only' })
  const cur = store.getTask(WS, 'f5a')
  const w = store.updateTaskCas(WS, 'f5a', cur.revision, (t) => {
    t.operations = [...(t.operations || []), { operation_id: 'op_f5a', kind: 'patch', state: 'running', file: F }]
    return { type: 'operation', data: { operation: { operation_id: 'op_f5a', kind: 'patch', state: 'running', file: F } } }
  })
  assert(w.ok === true, 'F5 先登记写操作成功')
  const r = await close('f5a', { expected_state_revision: cur.revision })
  assert(r.error === 'revision_conflict', 'F5 写登记先 → complete 拒绝（得 ' + JSON.stringify(r.error) + '）')
  assert(store.getTask(WS, 'f5a').lifecycle === 'active', 'F5 写登记先 → 任务仍 active')
  assert(base.task_id === 'f5a', 'F5a setup')
}
{
  const base = mkTask('f5b', { operations: [], evidence: [], result_kind: 'analysis_only' })
  const cur = store.getTask(WS, 'f5b')
  const r = await close('f5b', { expected_state_revision: cur.revision })
  assert(r.ok === true && r.observation.completed === true, 'F5 先关闭成功')
  const w = store.updateTaskCas(WS, 'f5b', cur.revision, (t) => {
    t.operations = [...(t.operations || []), { operation_id: 'op_f5b', kind: 'patch', state: 'running', file: F }]
    return { type: 'operation', data: { operation: { operation_id: 'op_f5b', kind: 'patch', state: 'running', file: F } } }
  })
  assert(w.ok === false && w.code === 'REVISION_CONFLICT', 'F5 关闭先 → 写登记被 CAS 拒绝（得 ' + JSON.stringify(w) + '）')
  assert(store.getTask(WS, 'f5b').lifecycle === 'completed' && !store.getTask(WS, 'f5b').operations.some(o => o.operation_id === 'op_f5b'), 'F5 关闭先 → 没有已写盘却被静默遗漏的登记')
  assert(base.task_id === 'f5b', 'F5b setup')
}

// ── F6：incomplete/cancel 遇未知写入/恢复义务：不掩盖；cancel 保留资产与效果核对 ──
{
  const mat = { read_ref: 'read_1', locator: { file_path: F }, canonical_path: F, file_version: { hash: A_HASH } }
  mkTask('f6', {
    operations: [patchOp('op_f6_ok', F, A_HASH), { operation_id: 'op_f6_i', kind: 'patch', state: 'indeterminate', file: F, request_id: 'rq_f6' }],
    evidence: [testEvidence('ev_f6', F, A_HASH)],
    materials: [mat],
    result_kind: 'partial',
  })
  const before = store.getTask(WS, 'f6')
  const r1 = await close('f6')
  assert(r1.observation.closed === false && r1.observation.effect_unknown === true, 'F6 未知写入阻断 complete（含 incomplete）')
  const r2 = await close('f6', { closure_mode: 'incomplete', reason: 'must not hide' })
  assert(r2.observation.closed === false && (r2.observation.blocked_by || []).length >= 1, 'F6 incomplete 也不掩盖待恢复')
  const r3 = await control.handle({ workspace_dir: WS, task_id: 'f6', action: 'cancel', reason: 'user aborted' })
  assert(r3.observation.cancelled === true && r3.observation.closure_outcome === 'incomplete' && r3.observation.recovery_assets_retained === true, 'F6 cancel 保留恢复资产并明确 incomplete（得 ' + JSON.stringify(r3.observation) + '）')
  assert(Array.isArray(r3.observation.effect_review) && r3.observation.effect_review.some(e => e.operation_id === 'op_f6_i'), 'F6 cancel 带未知效果核对清单')
  const after = store.getTask(WS, 'f6')
  assert(after.operations.length === before.operations.length && after.materials.length === 1 && after.evidence.length === 1, 'F6 cancel 不删 operations/materials/evidence')
  assert(after.operations.find(o => o.operation_id === 'op_f6_i')?.state === 'abandoned', 'F6 indeterminate 收口为 abandoned（保留锚点）')
}

// ── F7：关闭后 TTL/清理/重启：不改性质、不删恢复资产、不复活旧 ref ──
{
  const mat = { read_ref: 'read_1', locator: { file_path: F }, canonical_path: F, file_version: { hash: A_HASH } }
  mkTask('f7i', { operations: [patchOp('op_f7i', F, A_HASH)], evidence: [], materials: [mat], result_kind: 'partial' })
  const r = await close('f7i', { closure_mode: 'incomplete', reason: 'handoff' })
  assert(r.observation.completed === false, 'F7 setup incomplete close')
  mkTask('f7n', { operations: [], evidence: [], result_kind: 'analysis_only' })
  assert((await close('f7n')).observation.completed === true, 'F7 setup normal close')
  mkTask('f7l', { lifecycle: 'completed', node: 'completed', operations: [], evidence: [], result_kind: 'analysis_only' })
  ageFiles('f7i'); ageFiles('f7n'); ageFiles('f7l')
  const pr = store.pruneTasks(WS, { maxAgeHours: 1 })
  assert(pr.pruned >= 1, 'F7 正常关闭任务按 TTL 清理（得 ' + JSON.stringify(pr) + '）')
  assert(existsSync(snapPath('f7i')) && existsSync(evPath('f7i')), 'F7 incomplete 恢复资产不随 TTL 删除')
  assert(!existsSync(snapPath('f7n')) && !existsSync(evPath('f7n')), 'F7 normal completed 无义务 → 可清理')
  assert(existsSync(snapPath('f7l')), 'F7 legacy completed 无 closure 记录 → 保守保留')
  rmSync(snapPath('f7i'), { force: true })
  const rebuilt = store.getTask(WS, 'f7i')
  assert(rebuilt.lifecycle === 'completed' && rebuilt.completion?.closure_outcome === 'incomplete' && rebuilt.materials.length === 1, 'F7 重启/快照缺失后性质与资产保持')
  assert(rebuilt.materials[0].read_ref === 'read_1', 'F7 旧 read_ref 保留为历史，不自动复活新引用')
}

// ── B04 审查修复：维护/工作树/委派写入不能被当成只读；只读任务有当前失败也不能正常关闭 ──
{
  mkTask('maint', { operations: [{ operation_id: 'op_maint', kind: 'maintain', state: 'succeeded', files: [F] }], evidence: [], result_kind: 'partial' })
  const rm = await close('maint')
  assert(rm.observation.closed === false && rm.observation.unresolved.includes('behavior_test') && rm.observation.verification === 'unverified', 'maintain 写入必须要求当前行为测试（得 ' + JSON.stringify(rm.observation) + '）')
  const rc = await control.handle({ workspace_dir: WS, task_id: 'maint', action: 'cancel', reason: 'stop' })
  assert(rc.observation.closure_outcome === 'incomplete', 'maintain 写入的 cancel 必须是 incomplete 而不是 abandoned（得 ' + JSON.stringify(rc.observation) + '）')
  mkTask('maint2', { operations: [{ operation_id: 'op_maint2', kind: 'maintain', state: 'succeeded', files: [F] }], evidence: [], result_kind: 'partial' })
  const rmi = await close('maint2', { closure_mode: 'incomplete', reason: 'maintain unverified' })
  assert(rmi.observation.closed === true && rmi.observation.completed === false && rmi.observation.closure_outcome === 'incomplete', 'maintain 可显式 incomplete，不得冒充 not_applicable')

  mkTask('rf', { operations: [], evidence: [testEvidence('ev_rf', F, A_HASH, { result: 'failed', actual: { ran: true, exit_code: 1, duration_ms: 1, command: 'node --test' } })], result_kind: 'partial' })
  const rf = await close('rf')
  assert(rf.observation.closed === false && rf.observation.unresolved.includes('current_check_failed'), '只读任务有当前失败检查 → 不得正常关闭（得 ' + JSON.stringify(rf.observation) + '）')
  const rfi = await close('rf', { closure_mode: 'incomplete', reason: 'diagnosis failed' })
  assert(rfi.observation.closed === true && rfi.observation.completed === false && rfi.observation.closure_outcome === 'incomplete' && rfi.observation.verification === 'unverified', '只读失败可显式 incomplete，但 verification 不能是 not_applicable')

  mkTask('vr', { lifecycle: 'cancelled', node: 'cancelled', closure_outcome: 'incomplete', operations: [{ operation_id: 'op_vr_ab', kind: 'patch', state: 'abandoned', file: F }], materials: [] })
  const rr = await control.handle({ workspace_dir: WS, task_id: 'vr', action: 'reopen' })
  assert(rr.ok === true && rr.task.lifecycle === 'active', 'reopen 成功')
  rmSync(snapPath('vr'), { force: true })
  const vr = store.getTask(WS, 'vr')
  assert(vr.lifecycle === 'active' && !vr.closure_outcome && !vr.completion, 'reopen 后删快照重建不得复活旧 closure/completion（得 ' + JSON.stringify({ lc: vr.lifecycle, co: vr.closure_outcome, c: vr.completion }) + '）')
  const rvc = await close('vr')
  assert(rvc.observation.closed === false && (rvc.observation.effect_review || []).some(e => e.operation_id === 'op_vr_ab'), 'reopen 后 abandoned 写入仍阻断 normal close（得 ' + JSON.stringify(rvc.observation) + '）')

  mkTask('vl', { operations: [], evidence: [], result_kind: 'analysis_only' })
  const vcur = store.getTask(WS, 'vl')
  const vlw = store.updateTaskCas(WS, 'vl', vcur.revision, (t) => {
    t.lifecycle = 'completed'
    t.node = 'completed'
    return { type: 'lifecycle', data: { lifecycle: 'completed', node: 'completed' } }
  })
  assert(vlw.ok === true, 'legacy close event setup')
  rmSync(snapPath('vl'), { force: true })
  const vlb = store.getTask(WS, 'vl')
  assert(vlb.completion?.legacy_unknown === true && store.hasRecoveryObligation(vlb) === true, 'legacy lifecycle=completed 无 closure 记录 → legacy_unknown 且保留恢复义务（得 ' + JSON.stringify(vlb.completion) + '）')
  ageFiles('vl')
  const vpr = store.pruneTasks(WS, { maxAgeHours: 1 })
  assert(existsSync(snapPath('vl')), 'legacy completed 重放后仍不随 TTL 删除（pruned=' + vpr.pruned + '）')
}

// ── V1：当前相关通过才算；无关测试通过、旧 revision 通过都不算 ──
{
  mkTask('v1u', {
    operations: [batchOp('op_v1u', [F, G], { [F]: A_HASH, [G]: B_HASH })],
    evidence: [testEvidence('ev_v1u', F, A_HASH)],
    result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1,
  })
  const r = await close('v1u')
  assert(r.observation.closed === false && r.observation.unresolved.includes('behavior_test'), 'V1 无关测试通过不能覆盖 B（得 ' + JSON.stringify(r.observation.unresolved) + '）')

  mkTask('v1o', {
    operations: [patchOp('op_v1o', F, A_HASH)],
    evidence: [testEvidence('ev_v1o', F, A_HASH, { goal_revision: 1 })],
    result_kind: 'validated', validated_goal_revision: 1, goal_revision: 2,
  })
  const ro = await close('v1o')
  assert(ro.observation.closed === false && ro.observation.unresolved.includes('validation_revision_mismatch'), 'V1 旧 goal_revision 测试通过不算（得 ' + JSON.stringify(ro.observation.unresolved) + '）')

  const oldHash = 'sha256:' + '0'.repeat(64)
  mkTask('v1h', {
    operations: [patchOp('op_v1h', F, A_HASH)],
    evidence: [testEvidence('ev_v1h', F, oldHash)],
    result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1,
  })
  const rh = await close('v1h')
  assert(rh.observation.closed === false && rh.observation.unresolved.includes('validation_stale'), 'V1 旧输入版本测试通过 → stale（得 ' + JSON.stringify(rh.observation.unresolved) + '）')

  mkTask('v1ok', {
    operations: [patchOp('op_v1ok', F, A_HASH)],
    evidence: [testEvidence('ev_v1ok', F, A_HASH)],
    result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1,
  })
  const rok = await close('v1ok')
  assert(rok.observation.completed === true && rok.observation.closure_outcome === 'normal', 'V1 当前相关通过 → 正常关闭')
}

// ── V2：A 通过而 B 未跑/失败 → 不能正常关闭 ──
{
  mkTask('v2a', {
    operations: [batchOp('op_v2a', [F, G], { [F]: A_HASH, [G]: B_HASH })],
    evidence: [testEvidence('ev_v2a', F, A_HASH)],
    result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1,
  })
  const r = await close('v2a')
  assert(r.observation.closed === false && r.observation.unresolved.includes('behavior_test'), 'V2 A 通过、B 未跑 → 拒绝')

  mkTask('v2b', {
    operations: [batchOp('op_v2b', [F, G], { [F]: A_HASH, [G]: B_HASH })],
    evidence: [
      testEvidence('ev_v2b_a', F, A_HASH),
      testEvidence('ev_v2b_b', G, B_HASH, { result: 'failed', actual: { ran: true, exit_code: 1 } }),
    ],
    result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1,
  })
  const rb = await close('v2b')
  assert(rb.observation.closed === false && rb.observation.unresolved.includes('current_check_failed'), 'V2 B 失败 → 拒绝并保留失败（得 ' + JSON.stringify(rb.observation.unresolved) + '）')
}

// ── V3：incomplete 与旧消费者——taskHeader/status/resume/list 都不说正常完成 ──
{
  mkTask('v3', { operations: [patchOp('op_v3', F, A_HASH)], evidence: [], result_kind: 'partial' })
  const r = await close('v3', { closure_mode: 'incomplete', reason: 'unverified handoff' })
  assert(r.observation.completed === false && r.task.normally_completed === false && r.task.closure_outcome === 'incomplete', 'V3 complete 回执不冒充正常完成')
  const st = await control.handle({ workspace_dir: WS, task_id: 'v3', action: 'status' })
  assert(st.task.normally_completed === false && st.observation.closure_outcome === 'incomplete' && st.observation.normally_completed === false, 'V3 status 消费者一致')
  const rs = await control.handle({ workspace_dir: WS, task_id: 'v3', action: 'resume' })
  assert(/INCOMPLETE/.test(rs.observation.next_step || '') && !rs.allowed_actions.includes('code_patch'), 'V3 resume 明确 INCOMPLETE 且不推荐写')
  const listed = await statusMod.handle({ workspace_dir: WS })
  const item = (listed.observation.tasks || []).find(t => t.task_id === 'v3')
  assert(item && item.closure_outcome === 'incomplete' && item.normally_completed === false, 'V3 code_status list 透出 incomplete/normally_completed=false')
  const ctx = { getWorkspaceDir: () => WS, codeIndexService: { getFileByPath: () => null, getSymbolByStableId: () => null, initWorkspace: async () => {}, markIndexDirty: () => {} } }
  const rd = await readMod.handle({ workspace_dir: WS, task_id: 'v3', locator: { file_path: F } }, ctx)
  assert(/INCOMPLETE/.test(rd.observation?.note || '') && rd.warning === 'task_closed_incomplete_read_not_recorded', 'V3 code_read 终态读明确 INCOMPLETE 且不记材料')
  assert((rd.observation?.read_refs || []).length === 0, 'V3 code_read 终态不追加 read_ref')

  mkTask('v3l', { lifecycle: 'completed', node: 'completed', operations: [], evidence: [], result_kind: 'analysis_only' })
  const stl = await control.handle({ workspace_dir: WS, task_id: 'v3l', action: 'status' })
  assert(stl.task.closure_outcome === 'legacy_unknown' && stl.task.normally_completed === false, 'V3 legacy completed 不冒充 normal')
  const rsl = await control.handle({ workspace_dir: WS, task_id: 'v3l', action: 'resume' })
  assert(/legacy_unknown/.test(rsl.observation.next_step || ''), 'V3 resume 对 legacy completed 明确 unknown（得 ' + JSON.stringify(rsl.observation.next_step) + '）')
}

// ── V4：模型自报证据 / force 参数不能提高权限 ──
{
  mkTask('v4f', { operations: [patchOp('op_v4f', F, A_HASH)], evidence: [], result_kind: 'partial' })
  const rf = await close('v4f', { force: true })
  assert(rf.error === 'invalid_input' && /cannot be waived/.test(rf.message || ''), 'V4 force 参数拒绝（得 ' + JSON.stringify(rf) + '）')

  mkTask('v4m', {
    operations: [patchOp('op_v4m', F, A_HASH)],
    evidence: [{ ...testEvidence('ev_v4m', F, A_HASH), source: 'model', provenance: {} }],
    result_kind: 'validated', validated_goal_revision: 1, goal_revision: 1,
  })
  const rm = await close('v4m')
  assert(rm.observation.closed === false && rm.observation.unresolved.includes('behavior_test'), 'V4 模型自报证据不能提高权限（得 ' + JSON.stringify(rm.observation.unresolved) + '）')
}

console.log('\n=== test-b04-persistence: ' + pass + ' passed, ' + fail + ' failed ===')
process.exit(fail > 0 ? 1 : 0)
