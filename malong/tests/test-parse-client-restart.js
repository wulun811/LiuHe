// test-parse-client-restart.js — parse-client 协调重启的自锁与冷却期（2026-12-01 自查）
//
// 背景：daemon 被 SIGKILL 后，parse-client 熔断 → _restartProcess 拿 RESTART_LOCK 杀/清 socket → 调
// _startProcess。旧实现里 _startProcess 看到「锁文件新鲜」就以为别的会话在重启，空等 6s（等的是自己）；
// 若 daemon 是 10s 内刚起的（冷却期），_startProcess 直接返回 false。两条路都落进 60s half-open：
// 实测 kill -9 后 68.4s 才恢复。本文件对着真实二进制验恢复时间，不是读代码。
//
// 隔离：只用 os.tmpdir()/opencode/pcr-<pid>/ 下的私有 socket（继承的 MALONG_* 全剥掉），
// 结束时按 socket 前缀收掉本测试起的 daemon，不让测试自己变成泄漏源。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_WIN = process.platform === 'win32'
const IS_LINUX = process.platform === 'linux'
const ROOT = join(os.tmpdir(), 'opencode', `pcr-${process.pid}`)
const BIN_NAME = IS_WIN ? 'malong-parse.exe' : 'malong-parse'
const BIN = [
  process.env.MALONG_PARSE_BIN,
  join(__dirname, '..', '..', 'malong-parse', 'target', 'release', BIN_NAME),
  join(__dirname, '..', '..', 'malong-parse', 'target', 'debug', BIN_NAME),
  join(os.homedir(), '.local', 'bin', BIN_NAME),
].filter(Boolean).find((p) => existsSync(p))

let pass = 0, fail = 0, notRun = 0
function ok(cond, msg, detail) {
  if (cond) { pass++; console.log(`  ✓ ${msg}${detail ? ' — ' + detail : ''}`) }
  else { fail++; console.error(`  ✗ FAIL: ${msg}${detail ? ' — ' + detail : ''}`) }
}

// 某个 socket 前缀下还活着的 daemon（Linux 读 /proc/<pid>/environ：连 pid 文件被覆盖的孤儿也找得到）
function daemonsUnder(prefix) {
  if (IS_LINUX) {
    const out = []
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue
      let env, comm
      try { env = readFileSync(`/proc/${d}/environ`, 'utf-8'); comm = readFileSync(`/proc/${d}/comm`, 'utf-8') } catch { continue }
      if (comm.trim() !== 'malong-parse') continue
      const m = env.split('\0').find((x) => x.startsWith('MALONG_SOCKET='))
      if (m && m.slice('MALONG_SOCKET='.length).startsWith(prefix)) out.push(Number(d))
    }
    return out
  }
  return []
}

function killDaemonsUnder(prefix) {
  for (const pid of daemonsUnder(prefix)) { try { process.kill(pid, 'SIGKILL') } catch {} }
}

const CHILD = join(ROOT, 'restart-child.mjs')
// 子进程：连上（首次会拉起 daemon）→ 等 waitMs → SIGKILL daemon → 循环发真实请求直到恢复
const childSrc = (clientPath) => `
import { readFileSync, readdirSync } from 'node:fs'
import { init, connect, parse, disconnect } from ${JSON.stringify(clientPath)}
// 数一下这个 socket 上的 daemon 进程（私有 socket 的 daemon 会随启动者退出，所以必须在子进程活着时数）
const scan = (prefix) => {
  const out = []
  try {
    for (const d of readdirSync('/proc')) {
      if (!/^[0-9]+$/.test(d)) continue
      let env, comm
      try { env = readFileSync('/proc/' + d + '/environ', 'utf-8'); comm = readFileSync('/proc/' + d + '/comm', 'utf-8') } catch { continue }
      if (comm.trim() !== 'malong-parse') continue
      if (env.includes('MALONG_SOCKET=' + prefix)) out.push(Number(d))
    }
  } catch {}
  return out
}
const waitMs = Number(process.argv[2])
const t0 = Date.now()
const T = (m) => console.log(String(Date.now() - t0).padStart(6) + ' ' + m)
init({ log: (lvl, msg) => T('[' + lvl + '] ' + msg) })
const ok = await connect()
if (!ok) { console.log('CONNECT_FAILED'); process.exit(2) }
T('CONNECTED')
await new Promise((r) => setTimeout(r, waitMs))
let pid = NaN
try { pid = parseInt(readFileSync(process.env.MALONG_SOCKET + '.pid', 'utf-8').trim(), 10) } catch {}
if (!Number.isFinite(pid)) { console.log('NO_PID_FILE'); process.exit(3) }
try { process.kill(pid, 'SIGKILL') } catch (e) { console.log('KILL_FAILED ' + e.message); process.exit(4) }
T('KILLED ' + pid)
const t1 = Date.now()
for (let i = 0; i < 60; i++) {
  try { await parse('function a() { return 1 }', '.js'); T('RECOVERED ' + (Date.now() - t1)); T('DAEMONS ' + JSON.stringify(scan(process.env.MALONG_SOCKET))); await disconnect(); process.exit(0) } catch {}
  await new Promise((r) => setTimeout(r, 500))
}
console.log('TIMEOUT')
process.exit(5)
`

function runCase(label, waitMs) {
  const sock = join(ROOT, label + '.sock')
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('MALONG_')) env[k] = v
  env.MALONG_SOCKET = sock
  env.MALONG_PARSE_BIN = BIN
  const t0 = Date.now()
  const r = spawnSync(process.execPath, [CHILD, String(waitMs)], { env, encoding: 'utf-8', timeout: 120000 })
  const out = String(r.stdout || '') + String(r.stderr || '')
  const m = out.match(/RECOVERED (\d+)/)
  const dm = out.match(/DAEMONS (\[[^\]]*\])/)
  let daemonList = null
  try { daemonList = dm ? JSON.parse(dm[1]) : null } catch {}
  return { r, out, recovered: m ? Number(m[1]) : null, daemons: daemonList, elapsed: Date.now() - t0, sock }
}

console.log('== test-parse-client-restart ==')
// 重启锁归属：只认 parse-client 自己的 JSON 锁；同一文件也是 mcp-server 的纯文本 spawn 锁，
// 不能把「同一进程拿着 spawn 锁」误判成「自己的重启锁」（启动期会抢着 spawn 第二个 daemon）
{
  mkdirSync(ROOT, { recursive: true })
  const mod = await import(pathToFileURL(join(__dirname, '..', 'parse-client.js')).href)
  const lockProbe = join(ROOT, 'lock-probe.lock')
  writeFileSync(lockProbe, JSON.stringify({ pid: process.pid, ts: Date.now() }))
  ok(mod._restartLockIsMine(lockProbe) === true, '重启锁归属：自己的 JSON 锁 → mine')
  writeFileSync(lockProbe, String(process.pid) + ' ' + Date.now())
  ok(mod._restartLockIsMine(lockProbe) === false, '重启锁归属：mcp-server 纯文本 spawn 锁（同 pid）→ 不是 mine（照旧等 socket）')
  rmSync(lockProbe, { force: true })
  ok(mod._restartLockIsMine(lockProbe) === false, '重启锁归属：锁不存在 → 不是 mine')
}
if (!BIN) {
  notRun++
  console.log('  ⚠ NOT_RUN: malong-parse 二进制不存在（设 MALONG_PARSE_BIN 或 cargo build --release）')
} else if (IS_WIN) {
  notRun++
  console.log('  ⚠ NOT_RUN: Windows 无 SIGKILL daemon 的进程组语义，重启走不同分支')
} else {
  mkdirSync(ROOT, { recursive: true })
  writeFileSync(CHILD, childSrc(join(__dirname, '..', 'parse-client.js')))
  try {
    // ① 冷却期内（daemon 刚起 < 10s）被杀：冷却期不是给「协调重启」用的，必须立刻拉起
    {
      const c = runCase('cooldown', 1500)
      ok(c.r.status === 0 && c.recovered !== null, '① 冷却期内 kill -9 后能恢复', 'exit=' + c.r.status + ' recovered=' + c.recovered)
      ok(c.recovered !== null && c.recovered < 8000, '① 恢复耗时 < 8s（旧实现落 60s half-open）', c.recovered + 'ms')
      ok(!/restart already in progress, waiting for socket/.test(c.out), '① 不再对自己的重启锁空等（日志无 waiting for socket）', '')
      ok(!IS_LINUX || (Array.isArray(c.daemons) && c.daemons.length === 1), '① 恢复后该 socket 上只有一个 daemon（无双 spawn）', JSON.stringify(c.daemons))
      killDaemonsUnder(c.sock)
    }
    // ② 过了冷却期：旧实现在 _startProcess 里等自己持有的 RESTART_LOCK 6s，再落 60s half-open
    {
      const c = runCase('after-cooldown', 11000)
      ok(c.r.status === 0 && c.recovered !== null, '② 过冷却期 kill -9 后能恢复', 'exit=' + c.r.status + ' recovered=' + c.recovered)
      ok(c.recovered !== null && c.recovered < 8000, '② 恢复耗时 < 8s（旧实现实测 68.4s）', c.recovered + 'ms')
      ok(!IS_LINUX || (Array.isArray(c.daemons) && c.daemons.length === 1), '② 恢复后该 socket 上只有一个 daemon（无双 spawn）', JSON.stringify(c.daemons))
      killDaemonsUnder(c.sock)
    }
  } finally {
    killDaemonsUnder(ROOT)
    try { rmSync(ROOT, { recursive: true, force: true }) } catch {}
    ok(daemonsUnder(ROOT).length === 0, '清理：本测试起的 daemon 全部收掉', JSON.stringify(daemonsUnder(ROOT)))
  }
}
console.log(`== test-parse-client-restart: ${pass} passed, ${fail} failed, ${notRun} not_run ==`)
process.exit(fail ? 1 : 0)
