// test-index-doctor.js — 索引库体检脚本的失败路径（2026-12-01 自查）
//
// 钉住六件事（前四件是旧实现的缺陷）：
//   ① 没索引过的工作区被报成 PROBLEM / exit 1 且没有任何建议（其实是「还没索引」）；
//   ② 健康的库必须全绿；
//   ③ 真损坏：PROBLEM + 可执行的 --repair；修复要把主库与伴生文件整体搬走；
//   ④ 目录不可写：errno 说清，建议指向权限；
//   ⑤ 路径写法不一致（Windows 盘符大小写 / 分隔符 / 尾斜杠）会算出另一个 hash——按 metadata 反查给线索；
//   ⑥ SQLITE_BUSY（别的会话占着库）要有提示。
// 全部用真实文件系统 / 真实 SQLite 锁，脚本以子进程方式跑，断言退出码与 JSON 输出。
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MALONG_DIR = join(__dirname, '..')
const DOCTOR = join(MALONG_DIR, 'index-doctor.mjs')
const imp = (p) => import(pathToFileURL(p).href)
const { createDb, getBackendName } = await imp(join(MALONG_DIR, 'db-adapter.js'))

// 体检脚本查的是原生 SQLite 的文件/锁语义；sql.js（内存库）下显式跳过，避免把后端差异误报成回归
if (getBackendName() !== 'better-sqlite3') {
  console.log('test-index-doctor: skipped (native better-sqlite3 required; backend=' + getBackendName() + ')')
  process.exit(0)
}

let pass = 0
let fail = 0
function assert(cond, msg, detail) {
  if (cond) { pass++; console.log('  ✓ ' + msg) }
  else { fail++; console.log('  ✗ ' + msg + (detail ? ' — ' + String(detail).slice(0, 400) : '')) }
}
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0

const ROOT = join(tmpdir(), 'opencode', 'index-doctor')
try { rmSync(ROOT, { recursive: true, force: true }) } catch {}
mkdirSync(ROOT, { recursive: true })
const hashOf = (ws) => createHash('md5').update(resolve(ws)).digest('hex').slice(0, 12)

const spawnDoctor = (ws, args, stateDir) => spawnSync(process.execPath, [DOCTOR, '--workspace', ws, ...args], {
  encoding: 'utf-8',
  env: Object.assign({}, process.env, { MALONG_STATE_DIR: stateDir }),
  timeout: 60000,
})
const run = (ws, args = [], stateDir) => {
  const r = spawnDoctor(ws, ['--json', ...args], stateDir)
  let json = null
  try { json = JSON.parse(r.stdout) } catch {}
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr }
}
const newWs = (name) => { const ws = join(ROOT, name); mkdirSync(ws, { recursive: true }); return ws }
const newIndex = (ws, stateDir) => {
  const d = join(stateDir, 'workspaces', hashOf(ws))
  mkdirSync(d, { recursive: true })
  return d
}

// ── ①. 没索引过：不是故障 ──
{
  const state = join(ROOT, 'state-a')
  const ws = newWs('never-indexed')
  const r = run(ws, [], state)
  assert(!!r.json, '① 体检输出可解析 JSON', r.stdout + r.stderr)
  assert(r.code === 0, '① 没索引过的工作区 exit 0（旧实现 PROBLEM/exit 1）', r.stdout)
  assert(!!r.json && r.json.verdict.ok === true && r.json.indexed_as === null, '① 结论 ok 且没有反查命中', JSON.stringify(r.json && r.json.verdict))
  assert(!!r.json && r.json.stages.every((s) => s.ok), '① 所有阶段 ok', JSON.stringify(r.json && r.json.stages))
  const text = spawnDoctor(ws, [], state)
  assert(text.status === 0 && /No index DB for this workspace yet/.test(text.stdout), '① 文本模式说明「还没索引，调 reindex」', text.stdout)
}

// ── ②. 健康：全绿 ──
{
  const state = join(ROOT, 'state-b')
  const ws = newWs('healthy')
  const d = newIndex(ws, state)
  const db = await createDb(join(d, 'code-index.db'))
  db.exec('CREATE TABLE t (x INTEGER)')
  db.prepare('INSERT INTO t VALUES (1)').run()
  db.close()
  const r = run(ws, [], state)
  assert(r.code === 0 && !!r.json && r.json.verdict.ok === true, '② 健康的库 exit 0 / verdict ok', r.stdout)
  assert(!!r.json && r.json.stages.map((s) => s.stage).join(',').includes('write-probe'), '② 跑到了事务写入探针', JSON.stringify(r.json && r.json.stages))
}

// ── ③. 真损坏：PROBLEM + 可执行的 --repair；修复后整体搬走 ──
{
  const state = join(ROOT, 'state-c')
  const ws = newWs('corrupt')
  const d = newIndex(ws, state)
  const dbPath = join(d, 'code-index.db')
  writeFileSync(dbPath, 'this is definitely not a sqlite database')
  writeFileSync(dbPath + '-journal', 'hot-journal-bytes')
  const r = run(ws, [], state)
  assert(r.code === 1 && !!r.json && r.json.verdict.ok === false, '③ 垃圾库 exit 1 / PROBLEM', r.stdout)
  // SQLite 打开时会处理热日志（无效的 -journal 头会被它直接清掉）：诊断跑完再放 -journal，才能验证 --repair 把它一起搬走
  assert(!!r.json && !!r.json.verdict.first_failure && /^(open|journal_mode|integrity_check)$/.test(r.json.verdict.first_failure.stage), '③ 首个失败阶段是打开/读头（SQLITE_NOTADB）', JSON.stringify(r.json && r.json.verdict))
  assert(!!r.json && r.json.verdict.suggestions.join(' ').includes('--repair'), '③ 建议里给出 --repair', JSON.stringify(r.json && r.json.verdict.suggestions))
  const text = spawnDoctor(ws, [], state)
  assert(text.status === 1 && /verdict\s+PROBLEM/.test(text.stdout), '③ 文本模式 exit 1 + verdict PROBLEM', text.stdout)
  // journal_mode=PERSIST/TRUNCATE 下事务结束会留下 0 字节的 -journal（不是热日志，SQLite 打开时不动它）——
  // 它必须跟主库一起搬走；带内容的「热日志」SQLite 打开时自己会回滚/清掉，不在这里造
  writeFileSync(dbPath + '-journal', '')
  const fix = run(ws, ['--repair'], state)
  assert(fix.code === 0 && !!fix.json && !!fix.json.repair && fix.json.repair.ok === true, '③ --repair 成功且 exit 0', fix.stdout)
  const left = existsSync(d) ? readdirSync(d) : []
  assert(!existsSync(dbPath) && !existsSync(dbPath + '-journal') && left.filter((f) => f.indexOf('code-index.db.corrupt-') === 0).length === 2, '③ 主库与 -journal 一起搬走（.corrupt-* 两份）', left.join(','))
}

// ── ④. 目录不可写：errno 说清，建议指向权限 ──
// Windows 的 chmod 不改 ACL，0o555 目录照样能建文件——造不出该故障，明确跳过（不是通过）。
if (IS_ROOT || process.platform === 'win32') {
  console.log('  - skip ④ 目录只读（' + (IS_ROOT ? 'root 不受权限约束' : 'Windows chmod 不改 ACL') + '，造不出该故障）')
} else {
  const state = join(ROOT, 'state-d')
  const ws = newWs('readonly')
  const d = newIndex(ws, state)
  const db = await createDb(join(d, 'code-index.db'))
  db.exec('CREATE TABLE t (x INTEGER)')
  db.close()
  chmodSync(d, 0o555)
  let r = null
  try { r = run(ws, [], state) } finally { chmodSync(d, 0o700) }
  assert(!!r && r.code === 1 && !!r.json && r.json.verdict.ok === false, '④ 目录只读 exit 1', r && r.stdout)
  assert(!!r && !!r.json && r.json.stages.some((s) => s.stage === 'dir-writable' && !s.ok && /EACCES|EPERM/.test(String(s.code))), '④ dir-writable 失败并带 errno', JSON.stringify(r.json && r.json.stages))
  assert(!!r && !!r.json && r.json.verdict.suggestions.join(' ').includes('not writable'), '④ 建议指向目录权限', JSON.stringify(r.json && r.json.verdict.suggestions))
}

// ── ⑤. 路径写法不一致：反查给出「它是以什么路径被索引的」 ──
{
  const state = join(ROOT, 'state-e')
  const ws = newWs('Proj')
  const d = newIndex(ws, state)
  writeFileSync(join(d, 'metadata.json'), JSON.stringify({ workspace_dir: ws, last_accessed: new Date().toISOString() }))
  const other = join(ROOT, 'proj') // 另一种写法：大小写不同 → 另一个 hash
  const r = run(other, [], state)
  assert(r.code === 0, '⑤ 没索引过（另一种写法）不算故障', r.stdout)
  assert(!!r.json && !!r.json.indexed_as && r.json.indexed_as.workspace_dir === ws && r.json.indexed_as.hash === hashOf(ws), '⑤ 反查到真正的索引路径', JSON.stringify(r.json && r.json.indexed_as))
  const text = spawnDoctor(other, [], state)
  assert(/different spelling of the path/.test(text.stdout) && text.stdout.includes(ws), '⑤ 文本模式点明路径写法不一致', text.stdout)
}

// ── ⑥. 别的会话占着库（EXCLUSIVE 锁）：SQLITE_BUSY 要有提示 ──
{
  const state = join(ROOT, 'state-f')
  const ws = newWs('busy')
  const d = newIndex(ws, state)
  const holder = await createDb(join(d, 'code-index.db'))
  holder.pragma('journal_mode=DELETE')
  holder.exec('CREATE TABLE t (x INTEGER)')
  holder.pragma('locking_mode=EXCLUSIVE')
  holder.exec('BEGIN EXCLUSIVE')
  let r = null
  try { r = run(ws, [], state) } finally { try { holder.exec('ROLLBACK') } catch {} holder.close() }
  assert(!!r && r.code === 1 && !!r.json && r.json.verdict.ok === false, '⑥ 库被独占时 exit 1', r && r.stdout)
  assert(!!r && !!r.json && r.json.stages.some((s) => !s.ok && /SQLITE_BUSY/.test(String(s.code))), '⑥ 某阶段报 SQLITE_BUSY', JSON.stringify(r.json && r.json.stages))
  assert(!!r && !!r.json && r.json.verdict.suggestions.join(' ').includes('Close other sessions'), '⑥ 建议先关别的会话', JSON.stringify(r.json && r.json.verdict.suggestions))
}

// ── ⑦. 兼容档标记：显示 + --reset-profile 清除 ──
{
  const state = join(ROOT, 'state-g')
  const ws = newWs('compat-marker')
  const d = newIndex(ws, state)
  const dbPath = join(d, 'code-index.db')
  const db = await createDb(dbPath)
  db.exec('CREATE TABLE t (x INTEGER)')
  db.close()
  writeFileSync(dbPath + '.sqlite-profile', 'compat' + String.fromCharCode(10))
  const r = run(ws, [], state)
  assert(!!r.json && r.json.profile_marker === 'compat', '⑦ 体检报告里能看到兼容档标记', JSON.stringify(r.json && r.json.profile_marker))
  const text = spawnDoctor(ws, [], state)
  assert(/compat \(WAL was given up earlier/.test(text.stdout), '⑦ 文本模式说明标记含义与 --reset-profile', text.stdout)
  const reset = run(ws, ['--reset-profile'], state)
  assert(!!reset.json && !!reset.json.profile_reset && reset.json.profile_reset.had === 'compat' && reset.json.profile_marker === null, '⑦ --reset-profile 报告并清除标记', JSON.stringify(reset.json && reset.json.profile_reset))
  assert(!existsSync(dbPath + '.sqlite-profile'), '⑦ 标记文件已删除')
}

try { rmSync(ROOT, { recursive: true, force: true }) } catch {}
console.log('test-index-doctor: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
