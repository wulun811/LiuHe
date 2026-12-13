// test-recheck-074.js — malong-0.7.4 复验（DSH 2026-12-13 报告）回归锁
// 覆盖：P2 受保护不可读文件的 NO_BASE 指引（双 opt-out 一步到位、硬保护段先说路径拒绝）+
//          普通文件 NO_BASE 指引不变；
//       P3-1 code_status next_action 不带 action 字段（与目标 schema 对齐）；
//       P3-2 written===false 委派不进 written_files（unsupported/analysis-only 不触发覆盖义务）；
//       P3-3 env 模板后缀放宽（.env.local.example 一类）；
//       P3-4 code_audit 范围扩大在 summary/scope 明示（requested vs audited）。
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const TMP = join(os.tmpdir(), 'opencode', 'recheck074-test')
try { rmSync(TMP, { recursive: true, force: true }) } catch {}
const WS = join(TMP, 'ws')
mkdirSync(join(WS, 'src'), { recursive: true })
mkdirSync(join(WS, 'scratch'), { recursive: true })
mkdirSync(join(WS, '.git'), { recursive: true })
process.env.MALONG_STATE_DIR = join(TMP, 'state')
process.env.MALONG_ENTRY_STATE = '1'

let pass = 0, fail = 0
function assert(cond, msg) { if (cond) pass++; else { fail++; console.error('  FAIL:', msg) } }

const imp = (p) => import(pathToFileURL(p).href)
const shared = await imp(join(__dirname, '..', 'tools', 'entry-shared.js'))
const invMod = await imp(join(__dirname, '..', 'tools', 'tool-invoke-capability', 'handler.js'))
const ctlMod = await imp(join(__dirname, '..', 'tools', 'tool-code-control', 'handler.js'))
const patchMod = await imp(join(__dirname, '..', 'tools', 'tool-code-patch', 'handler.js'))
const fixImp = await imp(join(__dirname, '..', 'tools', 'tool-fix-imports', 'handler.js'))
const auditMod = await imp(join(__dirname, '..', 'tools', 'tool-code-audit', 'handler.js'))
const evidence = await imp(join(__dirname, '..', 'workflow', 'evidence.js'))
const writeRuntime = await imp(join(__dirname, '..', 'write-runtime.js'))
const { validateFilePath, findProtectedSegment } = await imp(join(__dirname, '..', 'error-codes.js'))

const ctxNull = { codeIndexService: null, langParserService: null }
const read = (f) => readFileSync(join(WS, f), 'utf-8')
const H = (s) => `sha256:${shared.sha256Hex(s)}`

function mkTask(id, extra = {}) {
  const t = { task_id: id, revision: 1, route: 'change', lifecycle: 'active', node: 'read', materials: [], operations: [], workspace_dir: WS, goal_revision: 1, ...extra }
  shared.putTask(WS, t, { type: 'task_created', task: t })
  return t
}

const wsFix = join(TMP, 'fiximp-ws')
const dataFix = join(TMP, 'fiximp-data')
mkdirSync(wsFix, { recursive: true })
mkdirSync(dataFix, { recursive: true })
writeFileSync(join(dataFix, 'code-index.db'), '')
const ctxF = { codeIndexService: { initWorkspace() {}, getReferences: async () => [], getModuleDependencies: async () => ({}) }, getWorkspaceDir: () => dataFix, langParserService: null }
const mockIndex = {
  async initWorkspace() {}, async indexBatch() { return [] }, markIndexDirty() {},
  async findDefinitions() { return [] }, async searchSymbols() { return [] },
  findSymbolsInFile() { return [] }, async getFileOutline() { return { outline: [] } },
  async getSymbolsAtLine() { return [] }, getSymbolByStableId() { return null },
  getFileByPath(f) { return { path: f, index_state: 'fresh' } },
}
const ctxMock = { codeIndexService: mockIndex, getWorkspaceDir: (w) => w }

// ── A. P3-3：模板后缀放宽（中间段允许；尾段非模板仍是秘密） ──
{
  assert(findProtectedSegment('.env.local.example')?.template === true, 'A .env.local.example 命中 template')
  assert(validateFilePath('.env.local.example', undefined, { forRead: true }).ok === true, 'A .env.local.example 可读')
  assert(validateFilePath('.env.prod.sample', undefined, { forRead: true }).ok === true, 'A .env.prod.sample 可读')
  assert(validateFilePath(join(WS, '.env.staging.template'), WS, { forRead: true }).ok === true, 'A 工作区内绝对模板路径可读')
  assert(validateFilePath('.env.example', undefined, { forRead: true }).ok === true, 'A .env.example 仍可读（不回退）')
  assert(validateFilePath('.env.production', undefined, { forRead: true }).blocked === true, 'A .env.production 仍拦')
  assert(validateFilePath('.env.local', undefined, { forRead: true }).blocked === true, 'A .env.local 仍拦')
  assert(validateFilePath('.env.example.local', undefined, { forRead: true }).blocked === true, 'A .env.example.local 非模板尾段仍按秘密拦')
  const wBlocked = validateFilePath('.env.local.example')
  assert(wBlocked.blocked === true && wBlocked.template === true && wBlocked.confirmable === true, 'A .env.local.example 写默认拦+确认')
}

// ── B. P2：受保护不可读文件的 NO_BASE 指引（code_patch 预检 + write-runtime 同口径） ──
writeFileSync(join(WS, '.env'), 'SECRET=x\n')
writeFileSync(join(WS, '.git', 'config'), '[core]\nbare = false\n')
writeFileSync(join(WS, 'src', 'normal.js'), 'export const n = 1\n')
{
  mkTask('task_nobase')
  const r0 = await patchMod.handle({ workspace_dir: WS, task_id: 'task_nobase', locator: { file_path: '.env' }, patch: { old_string: 'SECRET=x', new_string: 'SECRET=y' }, dry_run: false }, ctxNull)
  assert(r0.ok === false && r0.error === 'VERSION_CONFLICT' && r0.conflict_type === 'NO_BASE', `B .env 无基座 NO_BASE（得 ${JSON.stringify({ ok: r0.ok, e: r0.error, ct: r0.conflict_type })})`)
  assert(/allow_protected_path=true/.test(String(r0.suggestion || '')) && /allow_unsafe_no_base=true/.test(String(r0.suggestion || '')) && /not readable|refused/.test(String(r0.message || '') + String(r0.suggestion || '')), `B 指引点名双 flag 组合（得 suggestion=${String(r0.suggestion || '').slice(0, 110)}）`)
  assert(r0.next_action?.tool === 'code_patch' && r0.next_action?.args?.allow_protected_path === true && r0.next_action?.args?.allow_unsafe_no_base === true && r0.next_action?.args?.locator?.file_path === '.env', `B next_action 直接给可执行双旗重试（得 ${JSON.stringify(r0.next_action || null)}）`)
  assert(read('.env') === 'SECRET=x\n', 'B 被拒未落盘')
  // 照 next_action.args 原样重试 → 成功（端到端证明不再撞墙）
  const r1 = await patchMod.handle({ ...r0.next_action.args }, ctxNull)
  assert(r1.ok === true && read('.env') === 'SECRET=y\n', `B 照指引重试一次成功（得 ok=${r1.ok} err=${r1.error || r1.code}）`)

  // 硬保护段：先说路径拒绝，不给 code_read 死路
  const r2 = await patchMod.handle({ workspace_dir: WS, task_id: 'task_nobase', locator: { file_path: '.git/config' }, patch: { old_string: 'bare = false', new_string: 'bare = true' }, dry_run: false }, ctxNull)
  assert(r2.ok === false && r2.error === 'PATH_BLOCKED' && r2.confirmable === false && /never writable/.test(String(r2.message || '')), `B .git/config 直接 PATH_BLOCKED 硬拦（得 ${JSON.stringify({ e: r2.error, c: r2.confirmable, m: String(r2.message || '').slice(0, 70) })})`)
  assert(r2.next_action?.tool !== 'code_read', 'B 硬保护段不给 code_read next_action')

  // 普通文件：NO_BASE 指引保持 code_read（不回退）
  const r3 = await patchMod.handle({ workspace_dir: WS, task_id: 'task_nobase', locator: { file_path: 'src/normal.js' }, patch: { old_string: 'export const n = 1', new_string: 'export const n = 2' }, dry_run: false }, ctxNull)
  assert(r3.ok === false && r3.conflict_type === 'NO_BASE' && r3.next_action?.tool === 'code_read', `B 普通文件 NO_BASE 仍指引 code_read（得 ${JSON.stringify({ ct: r3.conflict_type, na: r3.next_action?.tool })})`)

  // write-runtime 单写路径同口径（classic write_symbol 底座）
  const r4 = await writeRuntime.writeSymbol({ workspace_dir: WS, locator: { file_path: '.env' }, patch: { old_string: 'SECRET=y', new_string: 'SECRET=z' }, allow_protected_path: true }, ctxNull)
  assert(r4.success === false && r4.error?.conflict_type === 'NO_BASE' && /allow_unsafe_no_base=true/.test(String(r4.error?.suggestion || '')) && r4.error?.next_action === undefined, `B writeSymbol 受保护 NO_BASE 给双旗且无死路 next_action（得 ${JSON.stringify(r4.error || null)}）`)
  const r5 = await writeRuntime.writeSymbols({ workspace_dir: WS, allow_protected_path: true, writes: [{ file_path: '.env', edit_mode: 'patch', patch: { old_string: 'SECRET=y', new_string: 'SECRET=z' } }] }, ctxNull)
  assert(r5.success === false && /allow_unsafe_no_base=true/.test(String(r5.error?.suggestion || r5.error?.message || '')) && r5.error?.next_action === undefined, `B writeSymbols 批量 NO_BASE 同口径（得 ${JSON.stringify(r5.error || null)}）`)
}

// ── C. P3-1：code_status next_action 不带 action 字段 ──
{
  mkTask('task_pend', { operations: [{ operation_id: 'op_pend', request_id: null, kind: 'invoke', tool: 'edit_batch', state: 'indeterminate', effects: ['workspace_write'], files: ['src/normal.js'], payload_hash: 'sha256:z', created: '2026-12-13T00:00:00.000Z' }], result_kind: 'partial' })
  const blk = await ctlMod.handle({ workspace_dir: WS, task_id: 'task_pend', action: 'complete' }, ctxNull)
  assert(blk.observation?.closed === false && blk.next_action?.tool === 'code_status' && !('action' in (blk.next_action?.args || {})), `C code_status next_action 无 action 字段（得 ${JSON.stringify(blk.next_action || null)}）`)
}

// ── D. P3-2：written===false 不进 written_files ──
writeFileSync(join(WS, 'scratch', 'impF.rb'), "require 'json'\nputs 1\n")
writeFileSync(join(WS, 'scratch', 'analysis.js'), "import _ from 'lodash'\n\nexport const x = 1\n")
writeFileSync(join(WS, 'scratch', 'fixed.js'), "import _ from 'lodash'\n\nexport const z = 1\n")
{
  assert(evidence.isWriteOperation({ kind: 'invoke', effects: ['workspace_write'], no_write: true }) === false, 'D no_write op 不是写操作')
  assert(evidence.isWriteOperation({ kind: 'invoke', effects: ['workspace_write'] }) === true, 'D 普通 invoke 写操作仍是写操作')

  mkTask('task_nowrite')
  const invRb = await invMod.handle({ workspace_dir: WS, task_id: 'task_nowrite', name: 'fix_imports', args: { file: 'scratch/impF.rb', auto_fix: true } }, ctxF)
  assert(invRb.operation_succeeded === true && invRb.result?.supported === false && invRb.result?.written === false && invRb.result?.language === 'ruby', `D .rb unsupported + written:false + language ruby（得 ${JSON.stringify({ os: invRb.operation_succeeded, sup: invRb.result?.supported, w: invRb.result?.written, lang: invRb.result?.language })})`)
  const opRb = (shared.getTask(WS, 'task_nowrite')?.operations || []).find(o => o.kind === 'invoke')
  const taskNow = shared.getTask(WS, 'task_nowrite')
  assert(opRb?.state === 'succeeded' && opRb?.no_write === true && !(opRb?.files || []).includes('scratch/impF.rb'), `D .rb op 落 no_write 且不记文件（得 ${JSON.stringify({ s: opRb?.state, nw: opRb?.no_write, f: opRb?.files })})`)
  assert(!evidence.writeFilesOf(taskNow).includes('scratch/impF.rb') && evidence.writeScopeUnknown(taskNow) === false, 'D .rb 不进 written_files 也不算 scope 未知')

  // analysis-only（没开 auto_fix）同样没真写
  const invAn = await invMod.handle({ workspace_dir: WS, task_id: 'task_nowrite', name: 'fix_imports', args: { file: 'scratch/analysis.js' } }, ctxF)
  assert(invAn.result?.written === false, `D analysis-only written=false（得 ${invAn.result?.written}）`)
  const taskAfterAn = shared.getTask(WS, 'task_nowrite')
  assert(!evidence.writeFilesOf(taskAfterAn).includes('scratch/analysis.js'), 'D analysis-only 文件不进 written_files')

  // 真写路径不变：auto_fix 删除后 written=true 且进 written_files
  const invFx = await invMod.handle({ workspace_dir: WS, task_id: 'task_nowrite', name: 'fix_imports', args: { file: 'scratch/fixed.js', auto_fix: true } }, ctxF)
  assert(invFx.operation_succeeded === true && invFx.result?.written === true, `D auto_fix 真写 written=true（得 ${JSON.stringify({ os: invFx.operation_succeeded, w: invFx.result?.written })})`)
  const taskAfterFx = shared.getTask(WS, 'task_nowrite')
  assert(evidence.writeFilesOf(taskAfterFx).includes('scratch/fixed.js'), 'D 真写文件仍进 written_files')

  // 直调 fix_imports 的 .rb 标签
  const direct = await fixImp.handle({ workspace_dir: WS, file: 'scratch/impF.rb', auto_fix: true }, ctxF)
  assert(direct.supported === false && direct.language === 'ruby' && direct.written === false && /ruby/.test(String(direct.note || '')), `D 直调 .rb 标签 ruby（得 lang=${direct.language} note=${String(direct.note || '').slice(0, 50)}）`)
}

// ── E. P3-4：code_audit 范围扩大在 summary/scope 明示 ──
writeFileSync(join(WS, 'src', 'a.js'), 'export const a = 1\n')
writeFileSync(join(WS, 'src', 'b.js'), 'export const b = 2\n')
writeFileSync(join(WS, 'src', 'c.js'), 'export const c = 3\n')
{
  mkTask('task_audit_scope', {
    materials: [
      { read_ref: 'read_1', locator: { file_path: 'src/a.js' }, canonical_path: 'src/a.js', file_version: { hash: H(read('src/a.js')) }, symbol_version: null },
      { read_ref: 'read_2', locator: { file_path: 'src/b.js' }, canonical_path: 'src/b.js', file_version: { hash: H(read('src/b.js')) }, symbol_version: null },
    ],
    operations: [{ operation_id: 'op_c', kind: 'patch', state: 'succeeded', file: 'src/c.js' }],
  })
  const au = await auditMod.handle({ workspace_dir: WS, task_id: 'task_audit_scope', action: 'run', checks: ['code_review'], scope: 'src/a.js' }, ctxMock)
  const sum = String(au.observation?.summary || '')
  assert(/applies to workspace checks only/.test(sum) && /3 file\(s\)/.test(sum), `E summary 明示范围扩大（得 ${sum.slice(0, 160)}）`)
  const sc = au.observation?.scope || {}
  assert(sc.requested === 'src/a.js' && sc.audited_count === 3 && JSON.stringify([...(sc.audited_files || [])].sort()) === JSON.stringify(['src/a.js', 'src/b.js', 'src/c.js']), `E observation.scope 给真实清单（得 ${JSON.stringify(sc)}）`)
  const ev0 = (au.observation?.evidence || [])[0]
  assert(Array.isArray(ev0?.actual?.scope?.file_list) && ev0.actual.scope.file_list.includes('src/b.js'), `E evidence actual.scope 带 file_list（得 ${JSON.stringify(ev0?.actual?.scope)}）`)
}

console.log(`== test-recheck-074: ${pass} passed, ${fail} failed ==`)
if (fail > 0) process.exit(1)
