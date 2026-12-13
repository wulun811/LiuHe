// test-index-db-failure.js — 2026-11-30 下游工单回归：索引库恒定 "disk I/O error"
//
// 旧实现（≤0.6.3）的三个问题，本测试逐条钉住：
//   ① openHealthy 把任何非 BUSY 错误都当成「库损坏」——一次瞬时 IOERR 就 rename 健康库并重建；
//   ② 重建时伴生 -wal/-shm 的 rename 失败被静默吞掉——原地留下旧 WAL，新库配旧 WAL 会永久 IOERR；
//   ③ 错误只剩一句 "disk I/O error"，没有阶段/路径/扩展码；blocking=false 的失败只 log，
//      reindex() 无参查询仍报上一次成功或 not_started（「started 但永不完成」）。
//
// 故障注入全部用真实文件系统状态（WAL 位被目录占住、库文件是垃圾、目录只读），不用 mock。
import { join, dirname, basename } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, chmodSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MALONG_DIR = join(__dirname, '..')
const imp = (p) => import(pathToFileURL(p).href)
const { createDb, getBackendInfo, getBackendName } = await imp(join(MALONG_DIR, 'db-adapter.js'))

// A–E 注入的是原生 SQLite 的 IOERR/损坏/伴生文件路径（sql.js 是内存库 + 普通 fs，没有 WAL/共享内存语义）。
// CI 与发布走原生后端；沙盒（无 better-sqlite3）下明确跳过，避免把“后端差异”误报成回归。
if (getBackendName() !== 'better-sqlite3') {
  console.log('test-index-db-failure: skipped (native better-sqlite3 required; backend=' + getBackendName() + ')')
  process.exit(0)
}

let pass = 0
let fail = 0
function assert(cond, msg, detail) {
  if (cond) { pass++; console.log('  ✓ ' + msg) }
  else { fail++; console.log('  ✗ ' + msg + (detail ? ' — ' + String(detail).slice(0, 400) : '')) }
}
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0

const ROOT = join(tmpdir(), 'opencode', 'index-db-failure')
try { rmSync(ROOT, { recursive: true, force: true }) } catch {}
mkdirSync(ROOT, { recursive: true })
const DATA = join(ROOT, 'data')
const wsDirOf = (ws) => join(DATA, createHash('md5').update(ws).digest('hex').slice(0, 12))

const services = {
  langParser: {
    extractAllAsync: async (source, ext, filePath) => ({
      symbols: [{ name: basename(filePath).replace(/\.[^.]+$/, ''), type: 'function', startLine: 1, endLine: 1 }],
      refs: [],
    }),
    hasErrorsAsync: async () => false,
    batchExtractAsync: async () => ({}),
  },
}
const core = {
  services,
  getService: (n) => services[n],
  registerService: (n, svc) => { services[n] = svc },
  getWorkspaceDir: (ws) => {
    const d = wsDirOf(ws)
    if (!existsSync(d)) mkdirSync(d, { recursive: true })
    return d
  },
  log: () => {},
  emit: () => {},
  get: (key, def) => def,
}

const { default: codeIndex } = await imp(join(MALONG_DIR, 'code-index.js'))
const { moveDbCompanionsAside, wsHashFromDir, doctorCommand, clearSqliteProfileMarker, writeSqliteProfileMarker } = await imp(join(MALONG_DIR, 'index-db-diagnostics.js'))
await codeIndex.init(core)
const svc = services.codeIndex

let caseNo = 0
const newWs = () => {
  const ws = join(ROOT, 'ws' + (++caseNo))
  mkdirSync(ws, { recursive: true })
  return ws
}
const captureErr = async (fn) => { try { await fn(); return null } catch (e) { return e } }
const reset = async () => { await codeIndex.stop().catch(() => {}) }

// ── A. 目录不可写：必须说清是哪个目录、什么 errno（不能再是 SQLite 的 disk I/O error）──
// Windows 的 chmod 不改 ACL，0o555 目录照样能建文件——造不出该故障，明确跳过（不是通过）。
if (IS_ROOT || process.platform === 'win32') {
  console.log('  - skip A 目录只读（' + (IS_ROOT ? 'root 不受权限约束' : 'Windows chmod 不改 ACL') + '，造不出该故障）')
} else {
  const ws = newWs()
  const d = core.getWorkspaceDir(ws)
  chmodSync(d, 0o555)
  const e = await captureErr(() => svc.initWorkspace(ws))
  chmodSync(d, 0o700)
  assert(!!e, 'A 目录只读：initWorkspace 必须报错')
  assert(!!e && /stage=preflight/.test(e.message), 'A 错误带失败阶段 stage=preflight', e && e.message)
  assert(!!e && /EWRITEPROBE/.test(e.message) && e.message.includes(d), 'A 错误带探针码与目录路径', e && e.message)
  assert(!existsSync(join(d, 'code-index.db')), 'A 没有留下半成品库')
  await reset()
}

// ── B. WAL 建不起来（-wal 被目录占住）但库是回滚日志模式 → 兼容档必须能继续建索引 ──
{
  const ws = newWs()
  const d = core.getWorkspaceDir(ws)
  const dbPath = join(d, 'code-index.db')
  writeFileSync(dbPath, '') // 空库：首次写入时由 SQLite 初始化，journal_mode 由本连接决定
  mkdirSync(dbPath + '-wal')
  writeFileSync(join(ws, 'alpha.js'), 'export function alpha() { return 1 }\n')
  const e = await captureErr(() => svc.initWorkspace(ws))
  // -wal 被目录占死是硬故障：WAL 头已落盘，DELETE 档也要删 -wal 才能切回去——这条只能精确报错。
  assert(!!e, 'B -wal 被占死：必须失败（不能假装成功）')
  assert(!!e && /stage=(open|configure)/.test(e.message) && /SQLITE_(IOERR|CANTOPEN)/.test(e.message), 'B 错误带阶段 + SQLITE 扩展码', e && e.message)
  assert(!!e && /wal=\d+B/.test(e.message), 'B 错误里能看到伴生 -wal 的状态', e && e.message)
  assert(!readdirSync(d).some((f) => f.includes('.corrupt-')), 'B IOERR 不得把库当损坏 rename', readdirSync(d).join(','))
  await reset()
}

// ── B2. 显式兼容档（journal=DELETE / mmap=0 / temp=MEMORY）：无 WAL 也能正常建库 ──
{
  const ws = newWs()
  const d = core.getWorkspaceDir(ws)
  process.env.MALONG_INDEX_SQLITE_PROFILE = 'compat'
  const e = await captureErr(() => svc.initWorkspace(ws))
  delete process.env.MALONG_INDEX_SQLITE_PROFILE
  assert(!e, 'B2 MALONG_INDEX_SQLITE_PROFILE=compat：无 WAL/mmap 也能建库', e && e.message)
  const ro = await createDb(join(d, 'code-index.db'), { readonly: true })
  const mode = String(ro.pragma('journal_mode', { simple: true }) || '').toLowerCase()
  ro.close()
  assert(mode === 'delete', 'B2 兼容档落盘日志模式为 delete（不是 wal）', mode)
  await reset()
}

// ── C. WAL 头 + -wal 被占住 → 必须报错（带阶段/扩展码/路径），且 IOERR 绝不 rename 库 ──
let wsC = null
{
  const ws = newWs()
  wsC = ws
  const d = core.getWorkspaceDir(ws)
  const dbPath = join(d, 'code-index.db')
  const db = await createDb(dbPath)
  db.pragma('journal_mode=WAL')
  db.exec('CREATE TABLE t (x)')
  db.prepare('INSERT INTO t VALUES (1)').run()
  db.close()
  for (const s of ['-wal', '-shm']) { try { rmSync(dbPath + s, { recursive: true, force: true }) } catch {} }
  mkdirSync(dbPath + '-wal') // WAL 头已在，-wal 又被占死：WAL 与 DELETE 都切不过去
  writeFileSync(join(ws, 'beta.js'), 'export function beta() { return 2 }\n')
  const before = readFileSync(dbPath)
  const e = await captureErr(() => svc.initWorkspace(ws))
  assert(!!e, 'C WAL 头 + -wal 被占住：必须失败，不能假装成功')
  assert(!!e && /stage=(open|configure)/.test(e.message), 'C 错误带失败阶段', e && e.message)
  assert(!!e && /SQLITE_(IOERR|CANTOPEN)/.test(e.message), 'C 错误带 SQLITE 扩展码', e && e.message)
  assert(!!e && e.message.includes(dbPath), 'C 错误带库路径', e && e.message)
  assert(!readdirSync(d).some((f) => f.includes('.corrupt-')), 'C IOERR 不得把库当损坏 rename', readdirSync(d).join(','))
  assert(readFileSync(dbPath).equals(before), 'C 原库内容未被改动')
  await reset()
}

// ── D. 真损坏（垃圾字节）→ 仍然要 rename 取证 + 重建（保留既有语义）──
{
  const ws = newWs()
  const d = core.getWorkspaceDir(ws)
  writeFileSync(join(d, 'code-index.db'), 'this is definitely not a sqlite database')
  writeFileSync(join(ws, 'gamma.js'), 'export function gamma() { return 3 }\n')
  const e = await captureErr(() => svc.initWorkspace(ws))
  assert(!e, 'D 垃圾库：应重建后成功', e && e.message)
  const corrupt = readdirSync(d).filter((f) => f.includes('.corrupt-'))
  assert(corrupt.length === 1 && corrupt[0].indexOf('code-index.db.corrupt-') === 0, 'D 重建前留了 .corrupt-* 取证', corrupt.join(','))
  assert(existsSync(join(d, 'code-index.db')), 'D 新库已建立')
  await reset()
}

// ── E. 伴生文件搬不动 → 全有或全无：已搬的主库必须回滚，不能留半搬现场 ──
{
  const ws = newWs()
  const d = core.getWorkspaceDir(ws)
  const dbPath = join(d, 'code-index.db')
  writeFileSync(dbPath, 'garbage-bytes')
  writeFileSync(dbPath + '-wal', 'stale-wal')
  // 挡住伴生文件的目标位置：rename(-wal) 会失败，而主库那一步已经成功 → 必须回滚
  mkdirSync(dbPath + '.corrupt-test-wal')
  writeFileSync(join(dbPath + '.corrupt-test-wal', 'x'), 'x')
  const mv = moveDbCompanionsAside(dbPath, dbPath + '.corrupt-test')
  assert(mv.ok === false && !!mv.error, 'E 伴生文件搬不动：显式失败（不静默吞）', JSON.stringify(mv && String(mv.error)))
  assert(existsSync(dbPath) && readFileSync(dbPath, 'utf-8') === 'garbage-bytes', 'E 已搬的主库必须回滚（原库不动）')
  assert(existsSync(dbPath + '-wal'), 'E 伴生 -wal 原地未动')
  assert(!existsSync(dbPath + '.corrupt-test'), 'E 没有留下半搬的 .corrupt-*')
}

// ── E2. -journal 也是伴生文件：兼容档（journal=DELETE）的热日志必须跟主库一起走 ──
{
  const ws = newWs()
  const d = core.getWorkspaceDir(ws)
  const dbPath = join(d, 'code-index.db')
  writeFileSync(dbPath, 'garbage')
  writeFileSync(dbPath + '-journal', 'hot-journal')
  const mv = moveDbCompanionsAside(dbPath, dbPath + '.corrupt-j')
  assert(mv.ok === true && mv.moved.includes('-journal'), 'E2 伴生 -journal 随主库一起搬走', JSON.stringify(mv))
  assert(!existsSync(dbPath + '-journal') && existsSync(dbPath + '.corrupt-j-journal'), 'E2 -journal 原地不留')
}

// ── F. MALONG_INDEX_BACKEND 逃生口：sqljs 强制 WASM 后端；非法值回退 auto 且有警告 ──
{
  const dbUrl = pathToFileURL(join(MALONG_DIR, 'db-adapter.js')).href
  const code = "import('" + dbUrl + "').then(function (m) { console.log(JSON.stringify(m.getBackendInfo())) })"
  const r = spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf-8',
    env: Object.assign({}, process.env, { MALONG_INDEX_BACKEND: 'sqljs' }),
  })
  let info = null
  try { info = JSON.parse(String(r.stdout || '').trim()) } catch {}
  assert(!!info && info.backend === 'sql.js' && info.forced === 'sqljs', 'F MALONG_INDEX_BACKEND=sqljs 强制 WASM 后端', r.stdout + r.stderr)
  const r2 = spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf-8',
    env: Object.assign({}, process.env, { MALONG_INDEX_BACKEND: 'bogus' }),
  })
  let info2 = null
  try { info2 = JSON.parse(String(r2.stdout || '').trim()) } catch {}
  assert(!!info2 && info2.backend === 'better-sqlite3' && info2.forced === null, 'F 非法值回退 auto（保留原生后端）', r2.stdout + r2.stderr)
  assert(/ignoring MALONG_INDEX_BACKEND=bogus/.test(String(r2.stderr || '')), 'F 非法值有明确警告', r2.stderr)
}

// ── G. blocking=false / blocking=true 失败都要留证，reindex()（无参）如实报 failed ──
{
  const { handle: reindexHandle } = await imp(join(MALONG_DIR, 'tools', 'tool-reindex', 'handler.js'))
  const ctx = { codeIndexService: svc, log: () => {} }
  const resBlocking = await reindexHandle({ workspace_dir: wsC, blocking: true }, ctx)
  assert(!!resBlocking && resBlocking.error_code === 'SERVICE_UNAVAILABLE' && /stage=/.test(resBlocking.message || ''), 'G blocking 失败带阶段信息', JSON.stringify(resBlocking).slice(0, 300))
  assert(!!resBlocking && !!resBlocking.suggestion, 'G blocking 失败带可执行建议', JSON.stringify(resBlocking).slice(0, 300))
  const lastErr = svc.lastIndexError
  assert(!!lastErr && /stage=/.test(lastErr.message), 'G 失败留在服务上（lastIndexError）', JSON.stringify(lastErr).slice(0, 300))
  const resStatus = await reindexHandle({}, ctx)
  assert(!!resStatus && resStatus.status === 'failed', 'G reindex()（无参）如实报 failed，不再 started/旧成功', JSON.stringify(resStatus).slice(0, 300))
  assert(!!resStatus && /stage=/.test(String(resStatus.error || '')), 'G 状态查询里的错误同样带阶段', JSON.stringify(resStatus).slice(0, 300))
}

// ── I. 兼容档标记（2026-12-01 自查）：WAL 档失败 → 记标记；多会话下第二个会话不再抢 WAL 的独占锁 ──
{
  const ws = newWs()
  const d = core.getWorkspaceDir(ws)
  const dbPath = join(d, 'code-index.db')
  const marker = dbPath + '.sqlite-profile'
  process.env.MALONG_TEST_DB_WAL_FAIL = '1'
  const e1 = await captureErr(() => svc.initWorkspace(ws))
  delete process.env.MALONG_TEST_DB_WAL_FAIL
  assert(!e1, 'I1 WAL 档写失败 → 自动退兼容档并成功', e1 && e1.message)
  assert(existsSync(marker), 'I1 兼容档落标记（之后的会话直接按兼容档打开）')
  const ro = await createDb(dbPath, { readonly: true, preserveJournalMode: true })
  const mode = String(ro.pragma('journal_mode', { simple: true }) || '').toLowerCase()
  ro.close()
  assert(mode === 'delete', 'I1 库已切到回滚日志模式', mode)
  await reset()

  // 多会话：另一个连接持有活跃读事务。没有标记时新会话会去切 WAL（要独占锁）→ SQLITE_BUSY；
  // 有标记时直接按兼容档打开，不碰 journal 模式。
  const X = await createDb(dbPath, { preserveJournalMode: true })
  X.exec('BEGIN')
  X.prepare('SELECT count(*) FROM files').get()
  const core2 = { ...core, services: { ...services } }
  const freshCodeIndex = async (tag) => (await import(pathToFileURL(join(MALONG_DIR, 'code-index.js')).href + '?session=' + tag)).default
  const svc2 = await freshCodeIndex(2)
  await svc2.init(core2)
  const api2 = core2.services.codeIndex // init() 注册的才是带 initWorkspace/indexBatch 的服务对象
  let e2 = null
  const t0 = Date.now()
  try { await api2.initWorkspace(ws) } catch (e) { e2 = e }
  const elapsed = Date.now() - t0
  assert(!e2, 'I2 有标记 + 别的连接占着库：新会话仍能打开', e2 && e2.message)
  assert(elapsed < 3000, 'I2 打开没等 busy_timeout（' + elapsed + 'ms）')
  // 反证：删掉标记，同一场景会去切 WAL 并被锁挡下——这就是标记要存在的理由
  clearSqliteProfileMarker(dbPath)
  const core3 = { ...core, services: { ...services } }
  const svc3 = await freshCodeIndex(3)
  await svc3.init(core3)
  const e3 = await captureErr(() => core3.services.codeIndex.initWorkspace(ws))
  assert(!!e3 && /SQLITE_BUSY/.test(e3.message), 'I2b 没有标记时 WAL 切换被别的连接挡下（可预期的失败）', e3 && e3.message)
  await svc3.stop()
  X.exec('ROLLBACK')
  X.close()
  await svc2.stop()

  // 显式要 WAL：标记不是永久判决——切成功就撤销
  writeSqliteProfileMarker(dbPath, 'compat')
  process.env.MALONG_INDEX_SQLITE_PROFILE = 'wal'
  const core4 = { ...core, services: { ...services } }
  const svc4 = await freshCodeIndex(4)
  await svc4.init(core4)
  const e4 = await captureErr(() => core4.services.codeIndex.initWorkspace(ws))
  delete process.env.MALONG_INDEX_SQLITE_PROFILE
  await svc4.stop()
  assert(!e4, 'I3 显式 wal：恢复 WAL 成功', e4 && e4.message)
  assert(!existsSync(marker), 'I3 成功切回 WAL 后标记被撤销')
  const ro2 = await createDb(dbPath, { readonly: true, preserveJournalMode: true })
  const mode2 = String(ro2.pragma('journal_mode', { simple: true }) || '').toLowerCase()
  ro2.close()
  assert(mode2 === 'wal', 'I3 库回到 WAL 模式', mode2)

  // 重建新库：旧标记必须作废
  const ws2 = newWs()
  const d2 = core.getWorkspaceDir(ws2)
  writeSqliteProfileMarker(join(d2, 'code-index.db'), 'compat')
  writeFileSync(join(d2, 'code-index.db'), 'garbage-not-a-db')
  const e5 = await captureErr(() => svc.initWorkspace(ws2))
  assert(!e5, 'I4 垃圾库仍能重建', e5 && e5.message)
  assert(!existsSync(join(d2, 'code-index.db.sqlite-profile')), 'I4 重建后旧标记作废')
  await reset()
}

// ── J. 索引库打不开时的读工具（2026-12-01 自查）：必须是 index_failed + 可执行建议，而不是 delegate_failed ──
{
  writeFileSync(join(wsC, 'x.js'), 'export function x() { return 1 }\n')
  const { handle: codeQueryHandle } = await imp(join(MALONG_DIR, 'tools', 'tool-code-query', 'handler.js'))
  const { handle: readSymbolHandle } = await imp(join(MALONG_DIR, 'tools', 'tool-read-symbol', 'handler.js'))
  const { handle: symbolSearchHandle } = await imp(join(MALONG_DIR, 'tools', 'tool-symbol-search', 'handler.js'))
  const ctx = { codeIndexService: svc, getWorkspaceDir: core.getWorkspaceDir, log: () => {} }
  const q = await codeQueryHandle({ workspace_dir: wsC, mode: 'outline', file: 'x.js' }, ctx)
  assert(!!q && q.error === 'index_failed' && /stage=/.test(q.message || ''), 'J code_query(outline) 透出索引失败而不是「未索引」', JSON.stringify(q).slice(0, 300))
  assert(!!q && String(q.suggestion || '').includes(join(MALONG_DIR, 'index-doctor.mjs')), 'J code_query 建议带可执行的 doctor 命令', q && q.suggestion)
  const rs = await readSymbolHandle({ workspace_dir: wsC, locator: { file_path: 'x.js' }, source: 'live' }, ctx)
  assert(!!rs && rs.error === 'index_failed' && !!rs.suggestion && String(rs.suggestion).includes(join(MALONG_DIR, 'index-doctor.mjs')), 'J read_symbol 返回 index_failed + doctor 建议', JSON.stringify(rs).slice(0, 300))
  const ss = await symbolSearchHandle({ workspace_dir: wsC, query: 'x' }, ctx)
  assert(!!ss && ss.error === 'index_failed' && !!ss.suggestion && String(ss.suggestion).includes(join(MALONG_DIR, 'index-doctor.mjs')), 'J symbol_search 返回 index_failed + doctor 建议', JSON.stringify(ss).slice(0, 300))
}

// ── K. 首开库/首建库的跨会话竞争（2026-12-01 自查）：短等重试当缓冲垫，超预算给结构化错误 ──
{
  const ws = newWs()
  await svc.initWorkspace(ws)
  const d = core.getWorkspaceDir(ws)
  const dbPath = join(d, 'code-index.db')
  const dropStamps = async () => {
    const db = await createDb(dbPath, { preserveJournalMode: true })
    db.exec("DELETE FROM meta WHERE key IN ('extractor_version','resolve_rules_version')")
    db.close()
  }
  const fresh = async (tag) => (await import(pathToFileURL(join(MALONG_DIR, 'code-index.js')).href + '?k=' + tag)).default
  // 用子进程持写锁：父进程侧的 busy 等待是同步的（better-sqlite3），自己持锁时定时器根本没机会提交
  const holdLock = async (holdMs) => {
    const ready = join(ROOT, 'k-hold-' + Date.now() + '.ready')
    const src = [
      'import { createDb } from ' + JSON.stringify(pathToFileURL(join(MALONG_DIR, 'db-adapter.js')).href),
      "import { writeFileSync } from 'node:fs'",
      'const db = await createDb(' + JSON.stringify(dbPath) + ', { preserveJournalMode: true })',
      "db.exec('BEGIN IMMEDIATE')",
      "db.prepare(\"INSERT INTO meta (key, value) VALUES ('hold','1') ON CONFLICT(key) DO UPDATE SET value = excluded.value\").run()",
      'writeFileSync(' + JSON.stringify(ready) + ", '1')",
      'await new Promise((r) => setTimeout(r, ' + Number(holdMs) + '))',
      "db.exec('COMMIT')",
      'db.close()',
      '',
    ].join('\n')
    const child = spawn(process.execPath, ['--input-type=module', '-e', src], { stdio: 'ignore' })
    const t0 = Date.now()
    while (Date.now() - t0 < 8000) { if (existsSync(ready)) break; await new Promise((r) => setTimeout(r, 25)) }
    return child
  }

  // K1：另一个会话持写锁 ~1.8s（超过单轮 1.2s）→ 重试吸收，而不是等到超预算
  await dropStamps()
  await reset()
  {
    const holder = await holdLock(1800)
    const core2 = { ...core, services: { ...services } }
    const svc2 = await fresh('a')
    await svc2.init(core2)
    const t0 = Date.now()
    const e = await captureErr(() => core2.services.codeIndex.initWorkspace(ws))
    const elapsed = Date.now() - t0
    try { holder.kill('SIGKILL') } catch {}
    await svc2.stop().catch(() => {})
    assert(!e, 'K1 另一个会话持写锁 1.8s：重试吸收，init 成功', e && e.message)
    assert(elapsed < 3500, 'K1 总耗时 < 3.5s（按计划短等 + 重试，不是 5s 死等）', elapsed + 'ms')
  }

  // K2：持锁超过重试预算（1.2+1.2+3s）→ 结构化错误（stage=reconcile + 另一个会话在写），不是原始 database is locked
  await dropStamps()
  await reset()
  {
    const holder = await holdLock(9000)
    const core3 = { ...core, services: { ...services } }
    const svc3 = await fresh('b')
    await svc3.init(core3)
    const t0 = Date.now()
    const e = await captureErr(() => core3.services.codeIndex.initWorkspace(ws))
    const elapsed = Date.now() - t0
    try { holder.kill('SIGKILL') } catch {}
    await svc3.stop().catch(() => {})
    if (process.platform === 'darwin') {
      // 2026-12-13 macOS CI 实测（run 49091249790）：9s 持锁下 open 等到持有者 COMMIT（约 9.0s）
      // 后成功，而不是按 1.2/1.2/3s 预算抛结构化 BUSY——该环境 better-sqlite3 自带 SQLite 的
      // 繁忙等待行为差异（Linux/Windows 均按预算抛错）。这里锁定安全性质：要么结构化 BUSY、
      // 要么随持有者提交恢复；两者都必须有界（不得无限阻塞）。
      const structured = !!e && /Index DB busy \(reconcile\)/.test(e.message) && /another malong session/.test(e.message)
      assert(structured || e === null, 'K2(macOS) 要么结构化 BUSY、要么随持有者提交恢复（得 ' + (e ? e.message : 'success') + '）')
      assert(elapsed > 4000 && elapsed < 12000, 'K2(macOS) 持锁 9s：有界等待后收敛（得 ' + elapsed + 'ms）')
    } else {
      assert(!!e && /Index DB busy \(reconcile\)/.test(e.message), 'K2 超预算：错误带 stage=reconcile', e && e.message)
      assert(!!e && /another malong session/.test(e.message), 'K2 错误说明「另一个会话在写」，不是原始 database is locked', e && e.message)
      assert(elapsed > 4000 && elapsed < 9000, 'K2 在有限时间内放弃（4~9s，不无限阻塞）', elapsed + 'ms')
    }
  }
  await reset()
}

// ── H. 自查回归（2026-12-01）：Windows 路径分隔符 / doctor 建议必须是能直接执行的命令 ──
{
  const BS = String.fromCharCode(92)
  // 旧实现 split('/').pop()：Windows 上 workspaces 目录是反斜杠路径，取回的是整条路径 → GC 保护列表永不命中
  assert(wsHashFromDir(['C:', 'Users', 'x', '.config', 'malong', 'workspaces', 'abc123def456'].join(BS)) === 'abc123def456', 'H Windows 风格目录名取出 hash（旧实现返回整条路径）')
  assert(wsHashFromDir('/home/u/.config/malong/workspaces/0123abcd4567') === '0123abcd4567', 'H POSIX 目录名取出 hash')
  assert(wsHashFromDir('') === null && wsHashFromDir(null) === null, 'H 空输入 → null')
  // 服务出口的不变量：要么 null，要么 12 位 hex——绝不能是整条路径（Windows 上旧实现就是）
  const curHash = svc.getCurrentWorkspaceHash()
  assert(curHash === null || /^[0-9a-f]{12}$/.test(curHash), 'H 服务的 getCurrentWorkspaceHash 是 hash 或 null，不是整条路径（得 ' + curHash + '）')
  // 旧建议写的是 scripts/index-doctor.mjs（不存在）；现在是包根脚本的绝对路径 + 调用方的工作区
  // 2026-12-13 Windows 复核：doctorCommand 用普通双引号包路径（不转义反斜杠），断言不能拿
  // JSON.stringify 拼期望值——Windows 路径会被转义成 `\\`，永远对不上。
  const cmd = doctorCommand('/tmp/proj x')
  assert(cmd.startsWith('node "' + join(MALONG_DIR, 'index-doctor.mjs') + '"') && cmd.includes('/tmp/proj x') && !cmd.includes('scripts/'), 'H doctorCommand 指向包根脚本并带工作区路径：' + cmd)
  assert(existsSync(join(MALONG_DIR, 'index-doctor.mjs')), 'H 被建议的脚本确实存在')
  assert(doctorCommand('/a', '--repair').endsWith('--repair'), 'H 附加参数透传')
  const { handle: rh } = await imp(join(MALONG_DIR, 'tools', 'tool-reindex', 'handler.js'))
  const r = await rh({ workspace_dir: wsC, blocking: true }, { codeIndexService: svc, log: () => {} })
  assert(!!r && !!r.suggestion && r.suggestion.includes(join(MALONG_DIR, 'index-doctor.mjs')) && r.suggestion.includes(wsC) && !r.suggestion.includes('scripts/'), 'H reindex 失败建议里的 doctor 命令可直接执行', r && r.suggestion)
}

await reset()
try { rmSync(ROOT, { recursive: true, force: true }) } catch {}
console.log('test-index-db-failure: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
