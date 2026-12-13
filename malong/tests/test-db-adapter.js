// test-db-adapter.js — SQLite 适配层（r35）
// 同一测试在 better-sqlite3（完整版）与 sql.js（沙盒版）后端下运行——
// 沙盒模拟（移除 better-sqlite3）时自动验证 sql.js 路径。
// 覆盖：prepare/get/all/run/transaction/pragma/持久化/只读 mtime 重载/坏行容错
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, rmSync, existsSync, statSync, cpSync, readdirSync } from 'node:fs'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
let pass = 0, fail = 0
function assert(cond, msg) {
  if (cond) { pass++ } else { fail++; console.error('  FAIL:', msg) }
}
const adapter = await import(pathToFileURL(join(__dirname, '..', 'db-adapter.js')).href)

const TMP = join(os.tmpdir(), 'opencode', 'db-adapter-test')
try { rmSync(TMP, { recursive: true, force: true }) } catch {}
mkdirSync(TMP, { recursive: true })
const DB = join(TMP, 't.db')

console.log(`  backend: ${adapter.getBackendName()}`)

// ── 基础 CRUD + 列名对象 ──
{
  const db = await adapter.createDb(DB)
  db.exec('CREATE TABLE IF NOT EXISTS t (a INTEGER, b TEXT)')
  db.prepare('INSERT INTO t VALUES (?, ?)').run(1, 'x')
  const all = db.prepare('SELECT * FROM t').all()
  assert(all.length === 1 && all[0].a === 1 && all[0].b === 'x', `all 返回列名对象（${JSON.stringify(all)}）`)
  const row = db.prepare('SELECT * FROM t WHERE a = ?').get(1)
  assert(row && row.b === 'x', 'get 返回单行')
  assert(db.prepare('SELECT * FROM t WHERE a = ?').get(999) === undefined, 'get 无行返回 undefined')
  db.close()
}

// ── run 返回形状 ──
{
  const db = await adapter.createDb(DB)
  const r = db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(2, 'y')
  assert(r.changes === 1, `run.changes=1（${JSON.stringify(r)}）`)
  assert(r.lastInsertRowid >= 2, `run.lastInsertRowid（${r.lastInsertRowid}）`)
  db.close()
}

// ── transaction 包装函数语义 + 回滚 ──
{
  const db = await adapter.createDb(DB)
  const val = db.transaction(() => { db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(3, 'z'); return 42 })()
  assert(val === 42, 'transaction 返回包装函数且 fn 返回值透传')
  let threw = false
  try {
    db.transaction(() => { db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(4, 'w'); throw new Error('boom') })()
  } catch { threw = true }
  assert(threw, 'transaction 异常上抛')
  assert(db.prepare('SELECT COUNT(*) AS c FROM t WHERE a = 4').get().c === 0, '回滚生效（a=4 不存在）')
  db.close()
}

// ── pragma integrity_check ──
{
  const db = await adapter.createDb(DB)
  const r = db.pragma('integrity_check')
  assert(Array.isArray(r) && r.length === 1 && r[0]?.integrity_check === 'ok', `integrity_check（${JSON.stringify(r)}）`)
  db.close()
}

// ── 持久化：写后重开可读 ──
{
  const db = await adapter.createDb(DB)
  db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(9, 'persisted')
  await new Promise(r => setTimeout(r, 700))
  db.close()
  const db2 = await adapter.createDb(DB)
  const n = db2.prepare('SELECT COUNT(*) AS c FROM t WHERE a = 9').get().c
  assert(n === 1, `持久化后重开可读（a=9 计数 ${n}）`)
  db2.close()
}

// ── 只读方 mtime 重载（写进程导出后自动重读）──
{
  const DB2 = join(TMP, 'ro.db')
  const w = await adapter.createDb(DB2)
  w.exec('CREATE TABLE IF NOT EXISTS ro (a INTEGER)')
  w.prepare('INSERT INTO ro VALUES (?)').run(1)
  await new Promise(r => setTimeout(r, 700))
  w.close()

  const ro = await adapter.createDb(DB2, { readonly: true })
  assert(ro.prepare('SELECT COUNT(*) AS c FROM ro').get().c === 1, '只读打开初始读取')
  // 写进程新增一行 → 只读方 mtime 重载
  const w2 = await adapter.createDb(DB2)
  w2.prepare('INSERT INTO ro VALUES (?)').run(2)
  await new Promise(r => setTimeout(r, 700))
  w2.close()
  assert(ro.prepare('SELECT COUNT(*) AS c FROM ro').get().c === 2, `只读方 mtime 重载自动看到新行（${ro.prepare('SELECT COUNT(*) AS c FROM ro').get().c}）`)
  ro.close()
}

// ── prepare 多次复用（statement 生命周期透明）──
{
  const db = await adapter.createDb(DB)
  const st = db.prepare('SELECT * FROM t WHERE a = ?')
  const r1 = st.get(1)
  const r2 = st.get(2)
  assert(r1 && r2 && r1.a === 1 && r2.a === 2, '同一 prepare 多次 get 均可用')
  db.close()
}

// ── r36: 嵌套 transaction（SAVEPOINT 兜底）──
{
  const db = await adapter.createDb(DB)
  const r = db.transaction(() => {
    db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(21, 'outer')
    return db.transaction(() => {
      db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(22, 'inner')
      return 'inner-ok'
    })()
  })()
  assert(r === 'inner-ok', '嵌套 transaction 返回值透传')
  assert(db.prepare('SELECT COUNT(*) AS c FROM t WHERE a IN (21, 22)').get().c === 2, '嵌套事务全部提交')
  let threw = false
  try {
    db.transaction(() => {
      db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(23, 'outer')
      db.transaction(() => { db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(24, 'inner'); throw new Error('inner boom') })()
    })()
  } catch { threw = true }
  assert(threw, '嵌套事务内层异常上抛')
  assert(db.prepare('SELECT COUNT(*) AS c FROM t WHERE a IN (23, 24)').get().c === 0, 'SAVEPOINT 回滚内外层均撤销')
  assert(db.prepare('SELECT COUNT(*) AS c FROM t WHERE a IN (21, 22)').get().c === 2, '回滚不伤先前已提交事务')
  db.close()
}

// ── r36: exec 多语句 + close 后行为 ──
{
  const db = await adapter.createDb(DB)
  db.exec('CREATE TABLE IF NOT EXISTS m (x INTEGER); INSERT INTO m VALUES (5); INSERT INTO m VALUES (6)')
  assert(db.prepare('SELECT COUNT(*) AS c FROM m').get().c === 2, 'exec 多语句全部执行')
  db.close()
  let threw = false
  try { db.prepare('SELECT * FROM m').all() } catch { threw = true }
  assert(threw, 'close 后查询抛错（与 better-sqlite3 语义一致）')
}

// ── r36: 只读方 size 变化重载（低精度 FS 下 mtime 相同但 size 变）──
{
  const DB3 = join(TMP, 'size.db')
  const w = await adapter.createDb(DB3)
  w.exec('CREATE TABLE IF NOT EXISTS s (a INTEGER)')
  w.prepare('INSERT INTO s VALUES (?)').run(1)
  await new Promise(r => setTimeout(r, 700))
  w.close()

  const ro = await adapter.createDb(DB3, { readonly: true })
  assert(ro.prepare('SELECT COUNT(*) AS c FROM s').get().c === 1, '只读初始读取')
  // 写进程新增一行 → size 必然变化 → 触发重载（mtime 可能也变，不影响断言）
  const w2 = await adapter.createDb(DB3)
  w2.prepare('INSERT INTO s VALUES (?)').run(2)
  await new Promise(r => setTimeout(r, 700))
  w2.close()
  assert(ro.prepare('SELECT COUNT(*) AS c FROM s').get().c === 2, 'size 变化触发重载')
  ro.close()
}

// ── R2 (0.6.2): better-sqlite3 模块在、原生 binding 缺失 → 必须回退 sql.js ──
// pnpm 忽略 build scripts 时 require('better-sqlite3') 成功（JS 入口在），
// 只有 new Database() 才会抛 "Could not locate the bindings file"。
// 旧 detectBackend 只看 require 是否抛错，会误判为 native 后端，所有工具调用失败。
{
  const SIM = join(TMP, 'no-native')
  mkdirSync(join(SIM, 'node_modules', 'better-sqlite3'), { recursive: true })
  cpSync(join(__dirname, '..', 'db-adapter.js'), join(SIM, 'db-adapter.js'))
  // 逐文件复制而非 cpSync(recursive)：这台 Node 22 在 Windows 上对含中文的源路径
  // 做递归 cpSync 会静默硬崩（exit 127，与 state-migrate.js 记录的 0xC0000409 同类）。
  mkdirSync(join(SIM, 'vendor'), { recursive: true })
  for (const name of readdirSync(join(__dirname, '..', 'vendor'))) {
    cpSync(join(__dirname, '..', 'vendor', name), join(SIM, 'vendor', name))
  }
  writeFileSync(join(SIM, 'node_modules', 'better-sqlite3', 'package.json'),
    JSON.stringify({ name: 'better-sqlite3', version: '11.10.0', main: 'index.js' }))
  writeFileSync(join(SIM, 'node_modules', 'better-sqlite3', 'index.js'),
    "module.exports = class Database { constructor() { throw new Error('Could not locate the bindings file') } }" + String.fromCharCode(10))
  const sim = await import(pathToFileURL(join(SIM, 'db-adapter.js')).href)
  assert(sim.getBackendName() === 'sql.js', 'native 模块在但 binding 缺失 → 回退 sql.js（得 ' + sim.getBackendName() + '）')
  const db = await sim.createDb(join(SIM, 'fallback.db'))
  db.exec('CREATE TABLE t (x INTEGER)')
  db.prepare('INSERT INTO t VALUES (?)').run(7)
  assert(db.prepare('SELECT x FROM t').get().x === 7, 'binding 缺失时 sql.js 回退可正常读写')
  db.close()
}

// ── ⑤ 2026-12-01 自查：opts.timeout 必须生效；preserveJournalMode 不得翻库的模式 ──
if (adapter.getBackendName() === 'better-sqlite3') {
  {
    const p = join(TMP, 'opts.db')
    const w = await adapter.createDb(p)
    w.pragma('journal_mode=DELETE')
    w.exec('CREATE TABLE t (x INTEGER)')
    w.close()
    const keep = await adapter.createDb(p, { preserveJournalMode: true, timeout: 800 })
    const keptMode = String(keep.pragma('journal_mode', { simple: true }) || '').toLowerCase()
    const busy = Number(keep.pragma('busy_timeout', { simple: true }))
    keep.close()
    assert(keptMode === 'delete', 'preserveJournalMode：打开不把回滚日志库翻成 WAL（得 ' + keptMode + '）')
    assert(busy === 800, 'opts.timeout 生效为 busy_timeout（得 ' + busy + '）')
    const flip = await adapter.createDb(p)
    const flipped = String(flip.pragma('journal_mode', { simple: true }) || '').toLowerCase()
    flip.close()
    assert(flipped === 'wal', '默认仍把库切到 WAL（既有行为不变，得 ' + flipped + '）')
  }
} else {
  console.log('  - skip: timeout/preserveJournalMode 是原生后端语义（sql.js 无 busy_timeout）')
}

try { rmSync(TMP, { recursive: true, force: true }) } catch {}
console.log(`== test-db-adapter: ${pass} passed, ${fail} failed ==`)
if (fail > 0) process.exit(1)
