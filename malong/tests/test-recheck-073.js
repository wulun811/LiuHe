// test-recheck-073.js — malong-0.7.3 复验（DSH 2026-12-13 报告）回归锁
// 覆盖：P1 invoke(fix_imports) 分类 indeterminate 锁死（写类标记 + success + files 去门控）
//          + complete 被挡回执出口口径与真守卫一致；
//       P1 .env.example 模板文件可读、写仍确认（单 opt-out）、读秘密走读口径文案；
//       P2 绝对路径 read_ref 可当写基座（code_read canonical 归一 + write-runtime 写入口归一）；
//       P3 code_maintain apply 与 fix_imports 同口径（尾换行提案/顶部收拢）+ base_versions 去重。
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const TMP = join(os.tmpdir(), 'opencode', 'recheck073-test')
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
const invMod = await imp(join(__dirname, '..', 'tools', 'tool-invoke-capability', 'handler.js'))
const checkMod = await imp(join(__dirname, '..', 'tools', 'tool-code-check', 'handler.js'))
const ctlMod = await imp(join(__dirname, '..', 'tools', 'tool-code-control', 'handler.js'))
const readMod = await imp(join(__dirname, '..', 'tools', 'tool-code-read', 'handler.js'))
const patchMod = await imp(join(__dirname, '..', 'tools', 'tool-code-patch', 'handler.js'))
const fixImp = await imp(join(__dirname, '..', 'tools', 'tool-fix-imports', 'handler.js'))
const maintainMod = await imp(join(__dirname, '..', 'tools', 'tool-code-maintain', 'handler.js'))
const { validateFilePath, protectedPathErrorExtra, findProtectedSegment } = await imp(join(__dirname, '..', 'error-codes.js'))
const writeRuntime = await imp(join(__dirname, '..', 'write-runtime.js'))

const ctxNull = { codeIndexService: null, langParserService: null }
const read = (f) => readFileSync(join(WS, f), 'utf-8')
const H = (s) => `sha256:${shared.sha256Hex(s)}`

function mkTask(id, extra = {}) {
  const t = { task_id: id, revision: 1, route: 'change', lifecycle: 'active', node: 'read', materials: [], operations: [], workspace_dir: WS, goal_revision: 1, ...extra }
  shared.putTask(WS, t, { type: 'task_created', task: t })
  return t
}

// fix_imports 专用 mock ctx（getWorkspaceDir 指向装有空 code-index.db 的 data 目录，与 test-recheck-072 F 同款）
const wsFix = join(TMP, 'fiximp-ws')
const dataFix = join(TMP, 'fiximp-data')
mkdirSync(wsFix, { recursive: true })
mkdirSync(dataFix, { recursive: true })
writeFileSync(join(dataFix, 'code-index.db'), '')
const ctxF = { codeIndexService: { initWorkspace() {}, getReferences: async () => [], getModuleDependencies: async () => ({}) }, getWorkspaceDir: () => dataFix, langParserService: null }

// ── A. P1 单元：classifyDelegatedOutcome 写类标记 ──
{
  const cls = invMod.classifyDelegatedOutcome
  assert(cls({ file: 'a.js', issues: [], fixes_applied: { imports_added: 0, imports_removed: 2, imports_trimmed: 0 } }).state === 'succeeded', 'A fixes_applied 对象 → succeeded（fix_imports 形态）')
  assert(cls({ edits_applied: 3 }).state === 'succeeded', 'A edits_applied → succeeded')
  assert(cls({ txn_id: 'txn_1' }).state === 'succeeded', 'A txn_id → succeeded')
  assert(cls({ files_written: 2 }).state === 'succeeded', 'A files_written → succeeded')
  assert(cls({ error: 'edit_failed', txn_id: 'txn_1', status: 'edit_failed' }).state === 'failed', 'A error 优先于 txn_id → failed（不冒充成功）')
  assert(cls({}).state === 'indeterminate', 'A 无任何标记仍 indeterminate（三态保守不变）')
  assert(cls({ fixes_applied: null }).state === 'indeterminate', 'A fixes_applied=null（锁定/守卫挡写）不冒充写成功')
  assert(cls({ success: true, fixes_applied: null }).state === 'succeeded', 'A success:true（执行完成）→ succeeded')
}

// ── B. P1 端到端复刻报告：invoke(fix_imports, auto_fix) 后 op succeeded + files 落账 + 可 validated ──
writeFileSync(join(WS, 'package.json'), JSON.stringify({ name: 'recheck073', scripts: { test: 'node tests/t.test.js' } }))
writeFileSync(join(WS, 'tests', 't.test.js'), "console.log('1 passing')\n")
writeFileSync(join(WS, 'scratch', 'imports4.js'), "import _ from 'lodash'\nimport { execSync } from 'child_process'\nimport { add } from './math.js'\n\nexport const y = add(1, 2)\n")
{
  mkTask('task_fiximp')
  const inv = await invMod.handle({ workspace_dir: WS, task_id: 'task_fiximp', name: 'fix_imports', args: { file: 'scratch/imports4.js', auto_fix: true } }, ctxF)
  assert(inv.operation_succeeded === true, `B invoke(fix_imports) operation_succeeded 不再 null（得 ${JSON.stringify(inv.operation_succeeded)} / err=${inv.error}）`)
  assert(inv.result?.success === true && inv.result?.fixes_applied?.imports_removed === 2, `B fix_imports 自带 success + removals=2（得 ${JSON.stringify({ s: inv.result?.success, fa: inv.result?.fixes_applied })}）`)
  const op = (shared.getTask(WS, 'task_fiximp')?.operations || []).find(o => o.kind === 'invoke')
  assert(op?.state === 'succeeded' && JSON.stringify(op.files) === JSON.stringify(['scratch/imports4.js']), `B op succeeded 且 files 落账（得 state=${op?.state} files=${JSON.stringify(op?.files)}）`)
  assert(read('scratch/imports4.js').startsWith("import { add }"), `B 文件已修且行正常（得 ${JSON.stringify(read('scratch/imports4.js').slice(0, 40))}）`)
  const ck = await checkMod.handle({ workspace_dir: WS, task_id: 'task_fiximp', checks: ['test'], run: true, request_id: 'ck_fiximp' }, {})
  assert(ck.observation?.result_kind === 'validated', `B code_check validated 不再被 indeterminate 锁（得 ${ck.observation?.result_kind}）`)
  const tAfter = shared.getTask(WS, 'task_fiximp')
  assert(!(tAfter.operations || []).some(o => ['prepared', 'indeterminate', 'running'].includes(o.state)), 'B 无 pending 操作（complete 不被挡）')
  const done = await ctlMod.handle({ workspace_dir: WS, task_id: 'task_fiximp', action: 'complete' }, ctxNull)
  assert(done.observation?.closed === true, `B 正常 complete 放行（得 ${JSON.stringify({ ok: done.ok, closed: done.observation?.closed, sum: String(done.observation?.summary || '').slice(0, 80) })})`)
}

// ── C. P1：files 抽取去门控——failed 的写委派也带候选文件（对账需要） ──
writeFileSync(join(WS, 'scratch', 'willfail.js'), 'export const a = 1\n')
{
  mkTask('task_failfiles')
  const inv = await invMod.handle({ workspace_dir: WS, task_id: 'task_failfiles', name: 'edit_batch', args: { file: 'scratch/willfail.js', edits: [{ old_string: '这行不存在', new_string: 'x' }] } }, { codeIndexService: null, langParserService: null, getWorkspaceDir: (w) => w })
  const op = (shared.getTask(WS, 'task_failfiles')?.operations || []).find(o => o.kind === 'invoke')
  assert(inv.operation_succeeded === false && op?.state === 'failed' && JSON.stringify(op.files) === JSON.stringify(['scratch/willfail.js']), `C failed 写操作也落候选文件（得 os=${inv.operation_succeeded} state=${op?.state} files=${JSON.stringify(op?.files)}）`)
  assert(JSON.stringify(invMod.extractWrittenFiles({ file: 'scratch/cand.js' }, {}, WS)) === JSON.stringify(['scratch/cand.js']), 'C 无标记结果同样能抽候选文件（indeterminate 对账不缺文件）')
}

// ── D. P1：.env.example 模板可读、写需单个确认、秘密读走读口径 ──
writeFileSync(join(WS, '.env.example'), 'API_KEY=\n# fill me\n')
writeFileSync(join(WS, '.env.local'), 'SECRET=hunter2\n')
{
  assert(findProtectedSegment('.env.example')?.template === true, 'D .env.example 命中 template 段')
  assert(validateFilePath('.env.example', undefined, { forRead: true }).ok === true, 'D 模板读放行（forRead）')
  assert(validateFilePath(join(WS, '.env.example'), WS, { forRead: true }).ok === true, 'D 模板绝对读放行')
  const wBlocked = validateFilePath('.env.example')
  assert(wBlocked.blocked === true && wBlocked.confirmable === true && wBlocked.template === true && /template/i.test(String(wBlocked.detail)), `D 模板写默认拦+确认口径（得 ${JSON.stringify({ b: wBlocked.blocked, c: wBlocked.confirmable, t: wBlocked.template })})`)
  assert(validateFilePath('.env.example', undefined, { allowProtectedPath: true }).ok === true, 'D 模板写带确认放行（单 opt-out）')
  const rBlocked = validateFilePath('.env.local', WS, { forRead: true })
  assert(rBlocked.blocked === true && rBlocked.for_read === true && /not readable/i.test(String(rBlocked.detail)) && !/retry the same write/.test(String(rBlocked.detail)), `D 秘密读走读口径文案（得 ${String(rBlocked.detail).slice(0, 90)}）`)
  const extraRead = protectedPathErrorExtra(rBlocked)
  assert(extraRead.confirm_required !== true && /not readable/i.test(String(extraRead.suggestion || '')), `D 读回执不点名不存在的确认参数（得 ${JSON.stringify(extraRead)}）`)
  const extraTpl = protectedPathErrorExtra(wBlocked)
  assert(extraTpl.confirm_required === true && extraTpl.template === true && /allow_protected_path=true/.test(String(extraTpl.suggestion || '')), 'D 模板写回执点名单确认')
  assert(validateFilePath('.env', WS, { forRead: true }).blocked === true, 'D .env 本体读仍拦')
  assert(validateFilePath('.env.production', WS, { forRead: true }).blocked === true, 'D .env.production 读仍拦')
  assert(validateFilePath('.env.sample', undefined, { forRead: true }).ok === true && validateFilePath('.env.dist', undefined, { forRead: true }).ok === true && validateFilePath('.env.template', undefined, { forRead: true }).ok === true, 'D .sample/.dist/.template 同口径可读')

  mkTask('task_env')
  const r1 = await readMod.handle({ workspace_dir: WS, task_id: 'task_env', locator: { file_path: '.env.example' } }, ctxNull)
  assert(r1.ok === true && !!r1.read_ref && /API_KEY/.test(String(r1.observation?.body_excerpt || '')), `D code_read .env.example 成功（得 ok=${r1.ok} err=${r1.error}）`)
  const blockedPatch = await patchMod.handle({ workspace_dir: WS, task_id: 'task_env', read_ref: r1.read_ref, patch: { old_string: '# fill me', new_string: '# set it in your shell' }, dry_run: false }, ctxNull)
  assert(blockedPatch.ok === false && /PATH_BLOCKED|path_blocked/.test(String(blockedPatch.error || blockedPatch.code)) && blockedPatch.confirm_required === true && read('.env.example') === 'API_KEY=\n# fill me\n', `D 未确认写被拦且未落盘（得 ${JSON.stringify({ ok: blockedPatch.ok, e: blockedPatch.error, cr: blockedPatch.confirm_required })})`)
  const okPatch = await patchMod.handle({ workspace_dir: WS, task_id: 'task_env', read_ref: r1.read_ref, patch: { old_string: '# fill me', new_string: '# set it in your shell' }, allow_protected_path: true, dry_run: false }, ctxNull)
  assert(okPatch.ok === true && read('.env.example') === 'API_KEY=\n# set it in your shell\n', `D 单确认即可写（不再连环 allow_unsafe_no_base，得 ok=${okPatch.ok} err=${okPatch.error || okPatch.code}）`)
}

// ── E. P2：绝对路径 read_ref 当写基座（读 canonical 归一 + 写入口归一） ──
writeFileSync(join(WS, 'src', 'abs3.js'), 'export const abs3 = 1\n')
{
  mkTask('task_abs')
  const r1 = await readMod.handle({ workspace_dir: WS, task_id: 'task_abs', locator: { file_path: join(WS, 'src/abs3.js') } }, ctxNull)
  assert(r1.ok === true && r1.observation?.target?.canonical_path === 'src/abs3.js', `E canonical_path 归一相对（得 ${r1.observation?.target?.canonical_path} / ok=${r1.ok}）`)
  const mat = (shared.getTask(WS, 'task_abs')?.materials || []).find(m => m.read_ref === r1.read_ref)
  assert(mat?.canonical_path === 'src/abs3.js' && mat?.locator?.file_path === 'src/abs3.js', `E 落账 material 同步相对（得 ${JSON.stringify({ c: mat?.canonical_path, l: mat?.locator?.file_path })})`)
  const wp = await patchMod.handle({ workspace_dir: WS, task_id: 'task_abs', read_ref: r1.read_ref, patch: { old_string: 'export const abs3 = 1', new_string: 'export const abs3 = 2' }, dry_run: false }, ctxNull)
  assert(wp.ok === true && read('src/abs3.js') === 'export const abs3 = 2\n', `E 绝对读出的 read_ref 可写（得 ok=${wp.ok} err=${wp.error || wp.code}）`)
}
// 历史落账的绝对 canonical（修复前任务）：write-runtime 写入口归一
writeFileSync(join(WS, 'src', 'abs4.js'), 'export const abs4 = 1\n')
{
  const r = await writeRuntime.writeSymbols({ workspace_dir: WS, writes: [{ file_path: join(WS, 'src/abs4.js'), locator: { file_path: join(WS, 'src/abs4.js') }, edit_mode: 'patch', patch: { old_string: 'export const abs4 = 1', new_string: 'export const abs4 = 2' }, base_version: { file: { hash: H('export const abs4 = 1\n') } } }], policy: { all_or_nothing: true } }, ctxNull)
  assert(r.success === true && read('src/abs4.js') === 'export const abs4 = 2\n', `E 写入口归一工作区内绝对路径（得 success=${r.success} err=${JSON.stringify(r.error || null)}）`)
  const outside = await writeRuntime.writeSymbols({ workspace_dir: WS, writes: [{ file_path: '/tmp/outside-recheck073.js', edit_mode: 'patch', patch: { old_string: 'a', new_string: 'b' } }] }, ctxNull)
  assert(outside.success === false && /PATH_BLOCKED/.test(String(outside.error?.code || '')), `E 区外绝对路径写仍拒（得 ${JSON.stringify(outside.error || null)}）`)
}

// ── F. P3：code_maintain apply 与 fix_imports 直调同口径（行头不留空行 + base 去重） ──
writeFileSync(join(WS, 'scratch', 'imports3.js'), "import _ from 'lodash'\nimport { execSync } from 'child_process'\nimport { add } from './math.js'\n\nexport const y = add(1, 2)\n")
{
  const ctxM = { codeIndexService: null, langParserService: null, maintainAnalyze: (a) => fixImp.handle(a, ctxF) }
  mkTask('task_maintain', { materials: [{ read_ref: 'read_1', locator: { file_path: 'scratch/imports3.js' }, canonical_path: 'scratch/imports3.js', file_version: { hash: H(read('scratch/imports3.js')) }, symbol_version: null }] })
  const r = await maintainMod.handle({ workspace_dir: WS, task_id: 'task_maintain', action: 'apply', dry_run: false }, ctxM)
  const after = read('scratch/imports3.js')
  assert(r.observation?.committed === true && after.startsWith("import { add }"), `F maintain apply 后行头干净（得 committed=${r.observation?.committed} head=${JSON.stringify(after.slice(0, 30))} err=${r.error || ''}）`)
  const op = (shared.getTask(WS, 'task_maintain')?.operations || []).find(o => o.kind === 'maintain' && o.state === 'succeeded')
  assert(JSON.stringify((op?.base_versions || []).map(b => b.file)) === JSON.stringify(['scratch/imports3.js']), `F base_versions 按文件去重（得 ${JSON.stringify(op?.base_versions)}）`)
}

// ── G. P1：complete 被挡回执——pending 时不点名 incomplete、incomplete 同样被拒；abandoned-only 仍点名 ──
{
  mkTask('task_indet', { operations: [{ operation_id: 'op_indet', request_id: null, kind: 'invoke', tool: 'fix_imports', state: 'indeterminate', effects: ['workspace_write'], files: ['scratch/imports4.js'], payload_hash: 'sha256:z', created: '2026-12-13T00:00:00.000Z' }], result_kind: 'partial' })
  const n1 = await ctlMod.handle({ workspace_dir: WS, task_id: 'task_indet', action: 'complete' }, ctxNull)
  assert(n1.observation?.closed === false && n1.next_action?.tool === 'code_status' && n1.next_action?.args?.closure_mode !== 'incomplete', `G pending 时 next_action 不再点名 incomplete（得 ${JSON.stringify(n1.next_action || null)}）`)
  assert(/also rejected/.test(String(n1.next_step || '')) && /cancel the task/.test(String(n1.next_step || '')), `G pending 时 next_step 说清三条真实出口（得 ${String(n1.next_step || '').slice(0, 120)}）`)
  const n2 = await ctlMod.handle({ workspace_dir: WS, task_id: 'task_indet', action: 'complete', closure_mode: 'incomplete', reason: 'probe' }, ctxNull)
  assert(n2.observation?.closed === false, `G pending 时 incomplete 同样被拒（口径一致，得 closed=${n2.observation?.closed}）`)

  // abandoned-only（cancel→reopen 后）仍走 incomplete 出口：next_action 点名且可成
  mkTask('task_aband', { operations: [{ operation_id: 'op_ab2', kind: 'patch', state: 'indeterminate', file: 'src/abs3.js', request_id: 'rq-ab2', payload_hash: 'sha256:z' }], result_kind: 'partial' })
  await ctlMod.handle({ workspace_dir: WS, task_id: 'task_aband', action: 'cancel', reason: 'probe' }, ctxNull)
  await ctlMod.handle({ workspace_dir: WS, task_id: 'task_aband', action: 'reopen', reason: 'probe' }, ctxNull)
  const a1 = await ctlMod.handle({ workspace_dir: WS, task_id: 'task_aband', action: 'complete' }, ctxNull)
  assert(a1.observation?.closed === false && a1.next_action?.args?.closure_mode === 'incomplete', `G abandoned-only 仍点名 incomplete 出口（得 ${JSON.stringify(a1.next_action || null)}）`)
  const a2 = await ctlMod.handle({ workspace_dir: WS, task_id: 'task_aband', action: 'complete', closure_mode: 'incomplete', reason: 'effects unverified after cancel probe' }, ctxNull)
  assert(a2.observation?.closed === true && a2.observation?.closure_outcome === 'incomplete', `G abandoned-only incomplete 可成（得 closed=${a2.observation?.closed}）`)
}

console.log(`== test-recheck-073: ${pass} passed, ${fail} failed ==`)
if (fail > 0) process.exit(1)
