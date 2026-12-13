// test-protected-path-confirm.js — 受保护路径「提示确认」而非硬拒绝（用户反馈 2026-12-13）
// 覆盖：validateFilePath 分级（confirmable vs 硬拦）、edit_transaction 未确认拦截→确认放行→
//       commit/undo/rollback 凭 manifest 记录、create/edit_multi、symlink 真目标重验、
//       code_patch/graph 写入口、经典 edit_batch 同口径。
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync } from 'node:fs'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const TMP = join(os.tmpdir(), 'opencode', 'protected-confirm-test')
try { rmSync(TMP, { recursive: true, force: true }) } catch {}
const WS = join(TMP, 'ws')
mkdirSync(join(WS, 'node_modules', 'pkg'), { recursive: true })
mkdirSync(join(WS, 'src'), { recursive: true })
process.env.MALONG_STATE_DIR = join(TMP, 'state')
process.env.MALONG_ENTRY_STATE = '1'

let pass = 0, fail = 0
function assert(cond, msg) { if (cond) pass++; else { fail++; console.error('  FAIL:', msg) } }

const { validateFilePath, findProtectedSegment } = await import(pathToFileURL(join(__dirname, '..', 'error-codes.js')).href)
const txn = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-edit-transaction', 'handler.js')).href)
const shared = await import(pathToFileURL(join(__dirname, '..', 'tools', 'entry-shared.js')).href)
const patch = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-code-patch', 'handler.js')).href)
const batchEdit = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-batch-edit', 'handler.js')).href)
const ctx = { codeIndexService: null, langParserService: null }
const read = (f) => readFileSync(join(WS, f), 'utf-8')

// ── A. validateFilePath 分级谓词 ──
{
  const b = validateFilePath('node_modules/pkg/x.js')
  assert(b.blocked === true && b.reason === 'protected_path' && b.segment === 'node_modules' && b.confirmable === true && /allow_protected_path=true/.test(b.detail), `A node_modules 默认拦+给确认路径（得 ${JSON.stringify(b)}）`)
  const ok = validateFilePath('node_modules/pkg/x.js', undefined, { allowProtectedPath: true })
  assert(ok.ok === true && ok.protected_confirmed === true && ok.protected_segment === 'node_modules', `A 确认放行（得 ${JSON.stringify(ok)}）`)
  assert(validateFilePath('.env.local').confirmable === true, 'A .env 可确认')
  assert(validateFilePath('certs/server.pem').confirmable === true, 'A .pem 可确认')
  for (const hard of ['.git/config', '.malong/state.json', '.ai-transactions/t1/manifest.json']) {
    const r = validateFilePath(hard, undefined, { allowProtectedPath: true })
    assert(r.blocked === true && r.confirmable === false, `A 硬段确认也不开 ${hard}（得 ${JSON.stringify(r)}）`)
  }
  assert(validateFilePath('src/normal.js').ok === true, 'A 普通路径放行')
  assert(findProtectedSegment('a/node_modules/b.js')?.name === 'node_modules', 'A findProtectedSegment 命中')
  assert(findProtectedSegment('src/ok.js') === null, 'A findProtectedSegment 未命中 null')
  // 工作区内绝对路径与相对同口径（旧实现绝对直接 ok 的不对称洞）
  const absBlocked = validateFilePath(join(WS, 'node_modules/pkg/x.js'), WS)
  assert(absBlocked.blocked === true && absBlocked.segment === 'node_modules', `A 绝对路径同样拦（得 ${JSON.stringify(absBlocked)}）`)
  assert(validateFilePath(join(WS, 'node_modules/pkg/x.js'), WS, { allowProtectedPath: true }).ok === true, 'A 绝对路径确认放行')
}

// ── B. edit_transaction：未确认拦截 → 确认放行 → commit/undo 凭记录 ──
const NM = 'node_modules/pkg/x.js'
writeFileSync(join(WS, NM), 'export const v = 1\n')
{
  const b = await txn.handle({ workspace_dir: WS, action: 'begin', name: 'prot1' }, ctx)
  const tid = b.txnId
  assert(!!tid, 'B begin')
  const r0 = await txn.handle({ workspace_dir: WS, action: 'edit', txn_id: tid, file: NM, edits: [{ old_string: 'v = 1', new_string: 'v = 2' }] }, ctx)
  assert(r0.ok === false && r0.error_code === 'PATH_BLOCKED' && r0.protected_segment === 'node_modules' && r0.confirm_required === true && r0.confirmable === true, `B 未确认拦截带 confirm_required（得 ${JSON.stringify({ ok: r0.ok, c: r0.error_code, s: r0.protected_segment, cr: r0.confirm_required })})`)
  assert(/allow_protected_path=true/.test(r0.message || '') && /allow_protected_path=true/.test(r0.suggestion || ''), 'B 拦截文案点名重试参数')
  assert(read(NM) === 'export const v = 1\n', 'B 未确认未落盘')
  const r1 = await txn.handle({ workspace_dir: WS, action: 'edit', txn_id: tid, file: NM, edits: [{ old_string: 'v = 1', new_string: 'v = 2' }], allow_protected_path: true }, ctx)
  assert(r1.ok === true && r1.status === 'staged' && r1.protected_confirmed === true && read(NM).includes('v = 2'), 'B 确认后放行落盘')
  const c = await txn.handle({ workspace_dir: WS, action: 'commit', txn_id: tid }, ctx)
  assert(c.status === 'committed', `B commit 不带确认标志凭 manifest 记录（得 ${c.status}/${c.error_code}）`)
  const u = await txn.handle({ workspace_dir: WS, action: 'undo_commit', txn_id: tid }, ctx)
  assert(u.status === 'undone' && read(NM) === 'export const v = 1\n', `B undo 不带标志凭记录恢复（得 ${u.status}，现 ${JSON.stringify(read(NM))}）`)
}

// ── C. rollback 凭记录 + edit_multi 确认 ──
{
  const b = await txn.handle({ workspace_dir: WS, action: 'begin', name: 'prot2' }, ctx)
  const tid = b.txnId
  const m = await txn.handle({ workspace_dir: WS, action: 'edit_multi', txn_id: tid, file_edits: [{ file: NM, edits: [{ old_string: 'v = 1', new_string: 'v = 3' }] }], allow_protected_path: true }, ctx)
  assert(m.ok === true && m.files?.[0]?.protected_confirmed === true && read(NM).includes('v = 3'), `C edit_multi 确认放行（得 ${JSON.stringify(m.files)}）`)
  const rb = await txn.handle({ workspace_dir: WS, action: 'rollback', txn_id: tid }, ctx)
  assert(rb.status === 'rolled_back' && read(NM) === 'export const v = 1\n', `C rollback 凭记录恢复（得 ${rb.status}）`)
}

// ── D. create 受保护路径 + 硬段永不放行 ──
{
  const b = await txn.handle({ workspace_dir: WS, action: 'begin', name: 'prot3' }, ctx)
  const tid = b.txnId
  const c0 = await txn.handle({ workspace_dir: WS, action: 'edit', txn_id: tid, create: true, file: 'node_modules/pkg/new.js', content: 'export const n = 1\n' }, ctx)
  assert(c0.ok === false && c0.error_code === 'PATH_BLOCKED' && !existsSync(join(WS, 'node_modules/pkg/new.js')), 'D create 未确认拦截')
  const c1 = await txn.handle({ workspace_dir: WS, action: 'edit', txn_id: tid, create: true, file: 'node_modules/pkg/new.js', content: 'export const n = 1\n', allow_protected_path: true }, ctx)
  assert(c1.ok === true && existsSync(join(WS, 'node_modules/pkg/new.js')), 'D create 确认放行')
  const rb = await txn.handle({ workspace_dir: WS, action: 'rollback', txn_id: tid }, ctx)
  assert(rb.status === 'rolled_back' && !existsSync(join(WS, 'node_modules/pkg/new.js')), 'D rollback 删除已确认创建的文件')
  const hard = await txn.handle({ workspace_dir: WS, action: 'edit', txn_id: tid, file: '.malong/evil.txt', edits: [{ old_string: 'a', new_string: 'b' }], allow_protected_path: true }, ctx)
  assert(hard.ok === false && hard.error_code === 'PATH_BLOCKED' && hard.confirmable === false && !hard.confirm_required, `D .malong 硬段确认也不开（得 ${JSON.stringify({ c: hard.error_code, cf: hard.confirmable })})`)
}

// ── E. symlink 真目标在受保护段：链接名无害也不能绕过确认门 ──
// Windows 非管理员/未开开发者模式时 symlink 直接 EPERM——造不出该场景，明确跳过（不是通过）。
let symlinkOk = true
try { symlinkSync(join(WS, NM), join(WS, 'link.js')) } catch (e) {
  if (e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EPRIVS' || e.code === 'ENOSYS')) {
    symlinkOk = false
    console.log('  - skip E symlink（本机无创建符号链接权限：' + e.code + '）')
  } else throw e
}
if (symlinkOk) {
  const b = await txn.handle({ workspace_dir: WS, action: 'begin', name: 'prot4' }, ctx)
  const tid = b.txnId
  const r0 = await txn.handle({ workspace_dir: WS, action: 'edit', txn_id: tid, file: 'link.js', edits: [{ old_string: 'v = 1', new_string: 'v = 9' }] }, ctx)
  assert(r0.ok === false && (r0.error_code === 'PATH_BLOCKED' || r0.status === 'edit_failed') && read(NM) === 'export const v = 1\n', `E symlink 指向 node_modules 未确认拦截（得 ${JSON.stringify({ ok: r0.ok, c: r0.error_code, s: r0.status, seg: r0.protected_segment })})`)
  const rb = await txn.handle({ workspace_dir: WS, action: 'rollback', txn_id: tid }, ctx)
  assert(rb.status === 'rolled_back', 'E rollback 收尾')
}

// ── F. code_patch（graph 写入口同口径）──
{
  const t = { task_id: 'task_prot', revision: 1, route: 'change', lifecycle: 'active', node: 'read', materials: [], operations: [], workspace_dir: WS }
  shared.putTask(WS, t, { type: 'task_created', task: t })
  const argsBase = { workspace_dir: WS, task_id: 'task_prot', locator: { file_path: NM }, edit_mode: 'patch', patch: { old_string: 'v = 1', new_string: 'v = 5' }, dry_run: false, allow_unsafe_no_base: true }
  const r0 = await patch.handle({ ...argsBase }, ctx)
  assert(r0.ok === false && r0.error === 'PATH_BLOCKED' && r0.confirm_required === true && r0.protected_segment === 'node_modules' && read(NM) === 'export const v = 1\n', `F code_patch 未确认拦截（得 ${JSON.stringify({ ok: r0.ok, e: r0.error, cr: r0.confirm_required })})`)
  const r1 = await patch.handle({ ...argsBase, allow_protected_path: true }, ctx)
  assert(r1.ok === true && read(NM).includes('v = 5'), `F code_patch 确认放行（得 ${JSON.stringify({ ok: r1.ok, e: r1.error })})`)
}

// ── G. 经典 edit_batch 同口径 ──
{
  const g0 = await batchEdit.handle({ workspace_dir: WS, file: NM, edits: [{ old_string: 'v = 5', new_string: 'v = 6' }] }, ctx)
  assert(g0.error_code === 'PATH_BLOCKED' && g0.confirm_required === true && read(NM).includes('v = 5'), `G edit_batch 未确认拦截（得 ${JSON.stringify({ c: g0.error_code, cr: g0.confirm_required })})`)
  const g1 = await batchEdit.handle({ workspace_dir: WS, file: NM, edits: [{ old_string: 'v = 5', new_string: 'v = 6' }], allow_protected_path: true }, ctx)
  assert(g1.success === true && read(NM).includes('v = 6'), `G edit_batch 确认放行（得 ${JSON.stringify({ s: g1.success, e: g1.error })})`)
}

for (const d of [TMP]) rmSync(d, { recursive: true, force: true })
console.log(`== test-protected-path-confirm: ${pass} passed, ${fail} failed ==`)
if (fail > 0) process.exit(1)
