// test-recheck-072.js — malong-0.7.2 复验（DSH 2026-12-13 报告）回归锁
// 覆盖：P1 invoke 写操作文件表落账 + 历史 excerpt 回溯修复 + write_scope_unknown 文案分流；
//       P2 edit_batch 的 no_base_version 提示与可选 base_version 强校验；
//       P3 code_audit 终态不落证据 / fix_imports 顶部空行收拢 / 绝对路径同口径 /
//          批量失败零写入声明 + base_versions 去重 / tsc_check form 点名 /
//          code_query impact 组合提示 / code_task target locator 字段名统一。
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const TMP = join(os.tmpdir(), 'opencode', 'recheck072-test')
try { rmSync(TMP, { recursive: true, force: true }) } catch {}
const WS = join(TMP, 'ws')
mkdirSync(join(WS, 'src'), { recursive: true })
mkdirSync(join(WS, 'tests'), { recursive: true })
mkdirSync(join(WS, 'scratch'), { recursive: true })
process.env.MALONG_STATE_DIR = join(TMP, 'state')
process.env.MALONG_ENTRY_STATE = '1'

let pass = 0, fail = 0
function assert(cond, msg) { if (cond) pass++; else { fail++; console.error('  FAIL:', msg) } }

const imp = (p) => import(pathToFileURL(p).href)
const shared = await imp(join(__dirname, '..', 'tools', 'entry-shared.js'))
const store = await imp(join(__dirname, '..', 'tools', 'entry-store.js'))
const evidence = await imp(join(__dirname, '..', 'workflow', 'evidence.js'))
const invMod = await imp(join(__dirname, '..', 'tools', 'tool-invoke-capability', 'handler.js'))
const checkMod = await imp(join(__dirname, '..', 'tools', 'tool-code-check', 'handler.js'))
const batchEdit = await imp(join(__dirname, '..', 'tools', 'tool-batch-edit', 'handler.js'))
const auditMod = await imp(join(__dirname, '..', 'tools', 'tool-code-audit', 'handler.js'))
const ctlMod = await imp(join(__dirname, '..', 'tools', 'tool-code-control', 'handler.js'))
const taskMod = await imp(join(__dirname, '..', 'tools', 'tool-code-task', 'handler.js'))
const readMod = await imp(join(__dirname, '..', 'tools', 'tool-code-read', 'handler.js'))
const queryMod = await imp(join(__dirname, '..', 'tools', 'tool-code-query', 'handler.js'))
const fixImp = await imp(join(__dirname, '..', 'tools', 'tool-fix-imports', 'handler.js'))
const actionMap = await imp(join(__dirname, '..', 'workflow', 'action-map.js'))
const batchMod = await imp(join(__dirname, '..', 'tools', 'tool-code-batch', 'handler.js'))

const mockIndex = {
  async initWorkspace() {}, async indexBatch() { return [] },
  markIndexDirty() {},
  async findDefinitions() { return [] }, async searchSymbols() { return [] },
  findSymbolsInFile() { return [] }, async getFileOutline() { return { outline: [] } },
  async getSymbolsAtLine() { return [] }, getSymbolByStableId() { return null },
  getFileByPath(f) { return { path: f, index_state: 'fresh' } },
}
const ctxMock = { codeIndexService: mockIndex, getWorkspaceDir: (w) => w }
const ctxNull = { codeIndexService: null, langParserService: null }
const read = (f) => readFileSync(join(WS, f), 'utf-8')
const H = (s) => `sha256:${shared.sha256Hex(s)}`

function mkTask(id, extra = {}) {
  const t = { task_id: id, revision: 1, route: 'change', lifecycle: 'active', node: 'read', materials: [], operations: [], workspace_dir: WS, goal_revision: 1, ...extra }
  shared.putTask(WS, t, { type: 'task_created', task: t })
  return t
}

// ── A. P1 单元：extractWrittenFiles 与历史回溯 ──
{
  assert(JSON.stringify(invMod.extractWrittenFiles({ success: true, diff: '--- a/scratch/x.js\n+++ b/scratch/x.js\n@@ -1 +1 @@\n-a\n+b\n' }, {}, WS)) === JSON.stringify(['scratch/x.js']), 'A diff 头抽文件')
  assert(JSON.stringify(invMod.extractWrittenFiles({ files: ['src/a.js', { file: 'src/b.js' }] }, {}, WS)) === JSON.stringify(['src/a.js', 'src/b.js']), 'A files[] 抽文件')
  assert(JSON.stringify(invMod.extractWrittenFiles({}, { file: 'scratch/y.js' }, WS)) === JSON.stringify(['scratch/y.js']), 'A 入参回退抽文件')
  assert(JSON.stringify(invMod.extractWrittenFiles({}, { file_path: join(WS, 'src/abs.js') }, WS)) === JSON.stringify(['src/abs.js']), 'A 入参绝对路径归一相对')
  assert(JSON.stringify(invMod.extractWrittenFiles({}, { file: '../evil.js' }, WS)) === JSON.stringify([]), 'A 穿越路径丢弃不猜测')
  const legacy = { operations: [{ operation_id: 'op_old', kind: 'invoke', tool: 'edit_batch', state: 'succeeded', effects: ['workspace_write'], files: [], result_excerpt: JSON.stringify({ success: true, diff: '--- a/scratch/legacy.js\n+++ b/scratch/legacy.js\n' }) }] }
  const rep = evidence.repairInvokeWriteScopes(legacy)
  assert(rep.repaired.includes('op_old') && evidence.writeScopeUnknown(rep.task) === false, 'A 历史 excerpt 回溯修复')
  const hopeless = { operations: [{ operation_id: 'op_x', kind: 'invoke', tool: 'edit_batch', state: 'succeeded', effects: ['workspace_write'], files: [], result_excerpt: '{"success":true,"txn_id":"t1"}' }] }
  const rep2 = evidence.repairInvokeWriteScopes(hopeless)
  assert(rep2.repaired.length === 0 && evidence.writeScopeUnknown(rep2.task) === true, 'A 抽不到保持 unknown 不猜测')
}

// ── B. P1 端到端复刻报告：invoke(edit_batch) 后任务必须能 validated ──
writeFileSync(join(WS, 'package.json'), JSON.stringify({ name: 'recheck072', scripts: { test: 'node tests/t.test.js' } }))
writeFileSync(join(WS, 'tests', 't.test.js'), "console.log('1 passing')\n")
writeFileSync(join(WS, 'scratch', 'unread.js'), 'export const u = 1\n')
{
  mkTask('task_p1')
  const inv = await invMod.handle({ workspace_dir: WS, task_id: 'task_p1', name: 'edit_batch', args: { file: 'scratch/unread.js', edits: [{ old_string: 'export const u = 1', new_string: 'export const u = 2' }] } }, ctxMock)
  assert(inv.ok === true && inv.operation_succeeded === true, `B invoke(edit_batch) 成功（得 ${JSON.stringify({ ok: inv.ok, e: inv.error, os: inv.operation_succeeded })})`)
  // P2 同步验证：任务下未读文件 → no_base_version 显式提示（结果里与动作里都说清）
  assert(inv.result?.no_base_version === true && /no_base_version/.test(String(inv.result?.warning || '')), `B/P2 未读文件带 no_base_version 提示（得 ${JSON.stringify({ nb: inv.result?.no_base_version, w: String(inv.result?.warning || '').slice(0, 60) })})`)
  const op = (shared.getTask(WS, 'task_p1')?.operations || []).find(o => o.kind === 'invoke')
  assert(op?.state === 'succeeded' && JSON.stringify(op.files) === JSON.stringify(['scratch/unread.js']), `B/P1 操作已落文件表（得 ${JSON.stringify(op?.files)}）`)
  const ck = await checkMod.handle({ workspace_dir: WS, task_id: 'task_p1', checks: ['test'], run: true, request_id: 'ck_p1' }, {})
  assert(ck.observation?.result_kind === 'validated', `B/P1 check 不再被无文件 invoke 锁死（得 ${ck.observation?.result_kind} / ${String(ck.observation?.summary || '').slice(0, 100)}）`)
}

// ── C. P1 历史任务：excerpt 可回溯修复并落盘；不可回溯时文案分流 ──
writeFileSync(join(WS, 'scratch', 'legacy.js'), 'export const l = 1\n')
{
  mkTask('task_legacy', { operations: [{ operation_id: 'op_leg', request_id: null, kind: 'invoke', tool: 'edit_batch', state: 'succeeded', effects: ['workspace_write'], files: [], result_excerpt: JSON.stringify({ success: true, diff: '--- a/scratch/legacy.js\n+++ b/scratch/legacy.js\n' }), created: new Date().toISOString() }], result_kind: 'partial' })
  const ck = await checkMod.handle({ workspace_dir: WS, task_id: 'task_legacy', checks: ['test'], run: true, request_id: 'ck_leg' }, {})
  assert(ck.observation?.result_kind === 'validated' && (ck.observation?.write_scope_repaired || []).includes('op_leg'), `C 历史任务 check 时回溯修复（得 ${ck.observation?.result_kind} / ${JSON.stringify(ck.observation?.write_scope_repaired)}）`)
  const opAfter = (shared.getTask(WS, 'task_legacy')?.operations || []).find(o => o.operation_id === 'op_leg')
  assert(JSON.stringify(opAfter?.files) === JSON.stringify(['scratch/legacy.js']), `C 修复已落盘（得 ${JSON.stringify(opAfter?.files)}）`)

  mkTask('task_hopeless', { operations: [{ operation_id: 'op_hop', request_id: null, kind: 'invoke', tool: 'edit_batch', state: 'succeeded', effects: ['workspace_write'], files: [], result_excerpt: '{"success":true,"txn_id":"t1"}', created: new Date().toISOString() }], result_kind: 'partial' })
  const ck2 = await checkMod.handle({ workspace_dir: WS, task_id: 'task_hopeless', checks: ['test'], run: true, request_id: 'ck_hop' }, {})
  const sum2 = String(ck2.observation?.summary || '')
  assert(ck2.observation?.result_kind !== 'validated' && ck2.observation?.write_scope_unknown === true && /write_scope_unknown/.test(sum2) && !/no patch applied/.test(sum2), `C 不可回溯单独文案（得 ${ck2.observation?.result_kind} / ${sum2.slice(0, 120)}）`)
}

// ── D. P2：edit_batch 可选 base_version 强校验 ──
writeFileSync(join(WS, 'src', 'base.txt'), 'one\ntwo\n')
{
  const bad = H('something else\n')
  const r0 = await batchEdit.handle({ workspace_dir: WS, file: 'src/base.txt', edits: [{ old_string: 'one', new_string: 'ONE' }], base_version: bad }, ctxNull)
  assert(r0.error === 'VERSION_CONFLICT' && read('src/base.txt') === 'one\ntwo\n', `D base 不符拒写（得 ${JSON.stringify({ e: r0.error, m: String(r0.message || '').slice(0, 60) })})`)
  const r1 = await batchEdit.handle({ workspace_dir: WS, file: 'src/base.txt', edits: [{ old_string: 'one', new_string: 'ONE' }], base_version: H('one\ntwo\n') }, ctxNull)
  assert(r1.success === true && read('src/base.txt') === 'ONE\ntwo\n', `D base 相符放行（得 ${JSON.stringify({ s: r1.success, e: r1.error })})`)
}

// ── E. P3：code_audit 不写终态任务 ──
{
  const tRes = await taskMod.handle({ workspace_dir: WS, goal: 'audit terminal probe' }, ctxMock)
  const tid = tRes?.task?.task_id
  assert(!!tid, 'E 建任务')
  await ctlMod.handle({ workspace_dir: WS, task_id: tid, action: 'cancel', reason: 'probe' }, ctxMock)
  const before = shared.getTask(WS, tid)
  const revBefore = before.revision, evBefore = (before.evidence || []).length
  const au = await auditMod.handle({ workspace_dir: WS, task_id: tid, action: 'run', checks: ['code_review'] }, ctxMock)
  const after = shared.getTask(WS, tid)
  assert(au.observation?.warning === 'task_terminal_not_recorded' && after.revision === revBefore && (after.evidence || []).length === evBefore, `E 终态审计不落证据不推 revision（得 warn=${au.observation?.warning} rev ${revBefore}→${after.revision} ev ${evBefore}→${(after.evidence || []).length}）`)
}

// ── F. P3：fix_imports 删顶部 imports 收拢开头空行 ──
{
  const ws2 = join(TMP, 'fiximp-ws')
  const data2 = join(TMP, 'fiximp-data')
  mkdirSync(ws2, { recursive: true })
  mkdirSync(data2, { recursive: true })
  writeFileSync(join(data2, 'code-index.db'), '')
  const ctxF = { codeIndexService: { initWorkspace() {}, getReferences: async () => [], getModuleDependencies: async () => ({}) }, getWorkspaceDir: () => data2, langParserService: null }
  writeFileSync(join(ws2, 'imports2.js'), "import _ from 'lodash'\nimport { execSync } from 'child_process'\n\nexport const x = 1\n")
  const r = await fixImp.handle({ workspace_dir: ws2, file: 'imports2.js', auto_fix: true }, ctxF)
  const after = readFileSync(join(ws2, 'imports2.js'), 'utf-8')
  assert(r.fixes_applied?.imports_removed >= 1 && after.startsWith('export const x = 1'), `F 删顶部双 import 后不以空行开头（得 ${JSON.stringify(after.slice(0, 40))}）`)
}

// ── G. P3：绝对路径同口径（工作区内接受并归一；受保护读口径不变）──
writeFileSync(join(WS, 'src', 'abs.js'), 'export const abs = 1\n')
{
  mkTask('task_abs')
  const r1 = await readMod.handle({ workspace_dir: WS, task_id: 'task_abs', locator: { file_path: join(WS, 'src/abs.js') } }, ctxNull)
  assert(r1.ok === true && !!r1.read_ref, `G 工作区内绝对路径可读（得 ${JSON.stringify({ ok: r1.ok, e: r1.error })})`)
  const r2 = await readMod.handle({ workspace_dir: WS, task_id: 'task_abs', locator: { file_path: join(WS, 'node_modules/pkg/x.js') } }, ctxNull)
  assert(r2.ok === false && /PATH_BLOCKED|path_blocked/.test(String(r2.error || r2.code)), `G 受保护路径读仍拦（得 ${JSON.stringify({ ok: r2.ok, e: r2.error, c: r2.code })})`)
}

// ── H. P3：tsc_check form 点名占位符 ──
{
  const a = actionMap.buildInvokeAction('tsc_check', 'workspace_dir=...')
  const form = actionMap.renderInvokeAction(a)
  assert(a.args_complete === false && a.missing_args.length === 0 && /workspace_dir/.test(form) && /placeholder/.test(form), `H form 点名未解析占位符（得 ${form}）`)
}

// ── I. P3：code_task target.locator 字段名统一 ──
{
  const r = await taskMod.handle({ workspace_dir: WS, goal: 'target echo probe', target: { file: 'src/abs.js', symbol: 'abs' } }, ctxMock)
  const loc = r.observation?.target?.locator
  assert(loc?.file_path === 'src/abs.js' && loc?.name === 'abs' && !('file' in (loc || {})) && !('symbol' in (loc || {})), `I target.locator 用 file_path/name（得 ${JSON.stringify(loc)}）`)
}

// ── J. P3：code_query impact 缺 file 给组合提示 ──
{
  const r = await queryMod.handle({ workspace_dir: WS, mode: 'impact' }, ctxMock)
  const txt = JSON.stringify(r)
  assert(r.ok === false && /impact requires file/.test(String(r.message || '')) && /symbol=/.test(txt), `J impact 缺参提示带 symbol 组合（得 ${txt.slice(0, 160)}）`)
}

// ── K. P3：批量失败零写入声明 + base_versions 去重 ──
writeFileSync(join(WS, 'src', 'dup.txt'), 'alpha\nbeta\ngamma\n')
{
  const t = { task_id: 'task_dup', revision: 1, route: 'change', lifecycle: 'active', node: 'read', materials: [{ read_ref: 'read_1', locator: { file_path: 'src/dup.txt' }, canonical_path: 'src/dup.txt', file_version: { hash: H('alpha\nbeta\ngamma\n') }, symbol_version: null }], operations: [], workspace_dir: WS }
  shared.putTask(WS, t, { type: 'task_created', task: t })
  const bad = await batchMod.handle({ workspace_dir: WS, task_id: 'task_dup', dry_run: false, writes: [{ read_ref: 'read_1', edit_mode: 'patch', patch: { old_string: 'beta', new_string: 'BETA' } }, { read_ref: 'read_1', edit_mode: 'patch', patch: { old_string: '不存在的行', new_string: 'X' } }] }, ctxNull)
  assert(bad.ok === false && bad.applied === 0 && bad.zero_writes === true && bad.atomic === true && read('src/dup.txt') === 'alpha\nbeta\ngamma\n', `K 批量失败声明零写入（得 ${JSON.stringify({ ok: bad.ok, a: bad.applied, z: bad.zero_writes, at: bad.atomic })})`)
  const good = await batchMod.handle({ workspace_dir: WS, task_id: 'task_dup', dry_run: false, writes: [{ read_ref: 'read_1', edit_mode: 'patch', patch: { old_string: 'beta', new_string: 'BETA' } }, { read_ref: 'read_1', edit_mode: 'patch', patch: { old_string: 'gamma', new_string: 'GAMMA' } }] }, ctxNull)
  const op = (shared.getTask(WS, 'task_dup')?.operations || []).find(o => o.kind === 'batch' && o.state === 'succeeded')
  assert(good.ok === true && (op?.base_versions || []).length === 1, `K 同文件两条编辑 base_versions 去重（得 ok=${good.ok} bv=${JSON.stringify(op?.base_versions)}）`)
}

console.log(`== test-recheck-072: ${pass} passed, ${fail} failed ==`)
if (fail > 0) process.exit(1)
