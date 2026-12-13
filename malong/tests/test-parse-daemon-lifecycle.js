// test-parse-daemon-lifecycle.js — malong-parse daemon 生命周期（进程级，真实二进制）
//
// 背景（2026-11-24 宿主侧泄漏报告）：启动器（mcp-server.js:166 / parse-client.js:374）以
// detached + unref 拉起 daemon 后没有任何路径回收；按用例隔离 MALONG_SOCKET 的 trial 脚手架
// 在一台机器上留下 114 个常驻进程 / 2816 线程。0.3.40 起 daemon 自己管生命周期
//（见 malong-parse/src/lifecycle.rs）。本文件对着真实二进制验**行为**，不是读代码：
// 每条断言对应报告的一条验收标准，且都是「daemon 该消失」的失败路径。
//
// 隔离：只用 os.tmpdir()/opencode/pl-<pid>/ 下的私有 socket，不碰线上共享 daemon
//（/tmp/malong-parse-<uid>.sock）。继承来的 MALONG_* 一律剥掉——结论不能依赖跑测试的人恰好设了什么。
// 清理：finally 里按 socket 前缀找出本测试起的全部 daemon（含启动器已死、成为孤儿的）逐个收掉；
// 收不干净本身算一条 FAIL，不让测试自己变成泄漏源。
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_WIN = process.platform === 'win32'
const IS_LINUX = process.platform === 'linux'
// 路径尽量短：macOS 的 Unix socket 路径上限 104 字节，os.tmpdir() 在那里本身就很长
const ROOT = join(os.tmpdir(), 'opencode', `pl-${process.pid}`)
const BIN_NAME = IS_WIN ? 'malong-parse.exe' : 'malong-parse'
const BIN_CANDIDATES = [
  process.env.MALONG_PARSE_BIN,
  join(__dirname, '..', '..', 'malong-parse', 'target', 'release', BIN_NAME),
  join(__dirname, '..', '..', 'malong-parse', 'target', 'debug', BIN_NAME),
  join(os.homedir(), '.local', 'bin', BIN_NAME),
].filter(Boolean)
const BIN = BIN_CANDIDATES.find((p) => existsSync(p))

// 报告的验收口径是「3 秒内」。空闲退出 = 阈值 + 一个自检周期（0.5s），多给 1s 余量。
const FAST_EXIT_MS = 3000
const IDLE_EXIT_MS = 4000

let pass = 0, fail = 0, notRun = 0
function ok(cond, msg, detail) {
  // 通过时也带上 detail：实测耗时写进日志，日志本身就是验收证据
  if (cond) { pass++; console.log(`  ✓ ${msg}${detail ? ' — ' + detail : ''}`) } else { fail++; console.error(`  ✗ FAIL: ${msg}${detail ? ' — ' + detail : ''}`) }
}
function skip(msg) { notRun++; console.log(`  ⚠ NOT_RUN: ${msg}`) }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const children = new Set()
function track(child) {
  children.add(child)
  child.log = ''
  child.on('exit', () => children.delete(child))
  return child
}

function envFor(sock, extra = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('MALONG_')) env[k] = v
  return { ...env, MALONG_SOCKET: sock, ...extra }
}

function alive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

function pidFilesUnder(dir, out = []) {
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) pidFilesUnder(p, out)
    else if (e.name.endsWith('.pid')) out.push(p)
  }
  return out
}

// 某个目录前缀下还活着的测试 daemon。Linux 读 /proc/<pid>/environ（权威：连 pid 文件被覆盖的孤儿也找得到）；
// 其他平台没有 /proc，退回 pid 文件。
function daemonsUnder(prefix) {
  if (IS_LINUX) {
    const out = []
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue
      let env, comm
      try {
        env = readFileSync(`/proc/${d}/environ`, 'utf-8')
        comm = readFileSync(`/proc/${d}/comm`, 'utf-8')
      } catch { continue }
      // 启动器（node）的 environ 里也有 MALONG_SOCKET：只数 daemon 本身
      if (comm.trim() !== 'malong-parse') continue
      const m = env.split('\0').find((x) => x.startsWith('MALONG_SOCKET='))
      if (m && m.slice('MALONG_SOCKET='.length).startsWith(prefix)) out.push(Number(d))
    }
    return out
  }
  const out = []
  for (const f of pidFilesUnder(prefix)) {
    let pid = NaN
    try { pid = parseInt(readFileSync(f, 'utf-8').trim(), 10) } catch {}
    if (Number.isFinite(pid) && alive(pid)) out.push(pid)
  }
  return out
}

// 这个 socket 路径上的 daemon（正常情况下 0 或 1 个）
function daemonsFor(sock) {
  if (IS_LINUX) return daemonsUnder(sock)
  try {
    const pid = parseInt(readFileSync(`${sock}.pid`, 'utf-8').trim(), 10)
    return Number.isFinite(pid) && alive(pid) ? [pid] : []
  } catch { return [] }
}

function rpc(sock, method, params = {}, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const c = net.createConnection(sock)
    const body = Buffer.from(JSON.stringify({ id: 'lifecycle', method, params }))
    const frame = Buffer.alloc(4 + body.length)
    frame.writeUInt32BE(body.length, 0)
    body.copy(frame, 4)
    let buf = Buffer.alloc(0)
    let done = false
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); c.destroy(); resolve(v) }
    const timer = setTimeout(() => finish(null), timeoutMs)
    c.on('connect', () => c.write(frame))
    c.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length >= 4) {
        const len = buf.readUInt32BE(0)
        if (buf.length >= 4 + len) { try { finish(JSON.parse(buf.subarray(4, 4 + len).toString())) } catch { finish(null) } }
      }
    })
    c.on('error', () => finish(null))
  })
}
const health = async (sock, timeoutMs) => ((await rpc(sock, 'health', {}, timeoutMs)) || {}).result || null

function startDaemon(sock, extraEnv = {}) {
  // stdout 也收：daemon 的常规日志（tracing）走 stdout，「已在运行」之类的话只有在那里看得到
  const child = spawn(BIN, [], { env: envFor(sock, extraEnv), stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (d) => { child.log = (child.log + d.toString()).slice(-1500) })
  }
  return track(child)
}

async function waitForDaemon(sock, timeoutMs = 8000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const h = await health(sock, 600)
    if (h) return h
    await sleep(50)
  }
  return null
}

// 等 daemon 消失；返回用了多少 ms，超时返回 -1
async function waitForGone(sock, timeoutMs) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (daemonsFor(sock).length === 0) return Date.now() - t0
    await sleep(100)
  }
  return -1
}

const exitOf = (child, timeoutMs) => new Promise((resolve) => {
  if (child.exitCode != null || child.signalCode != null) return resolve(child.exitCode)
  const timer = setTimeout(() => resolve(null), timeoutMs)
  if (timer.unref) timer.unref()
  child.once('exit', (code) => { clearTimeout(timer); resolve(code) })
})

// 与 mcp-server.js:166 / parse-client.js:374 同款：detached + unref，启动器对 daemon 的生死不闻不问。
// mode：'exit' = socket 就绪后正常退出（exit 0）；'hold' = 保持运行，等外部信号。
const LAUNCHER = `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const c = spawn(process.env.BIN, [], { detached: true, stdio: ['ignore', 'ignore', 'ignore'] })
c.on('error', (e) => { process.stderr.write('daemon spawn error: ' + e.message + '\\n'); process.exit(9) })
c.unref()
const wait = setInterval(() => {
  if (fs.existsSync(process.env.SOCK)) {
    clearInterval(wait)
    process.stderr.write('ready\\n')
    if (process.argv[1] === 'exit') setTimeout(() => process.exit(0), 150)
    else setInterval(() => {}, 1000) // hold：unref 过的子进程撑不住事件循环，得自己留一个活句柄等信号
  }
}, 50)
`
function startViaLauncher(sock, extraEnv = {}, mode = 'hold') {
  const child = spawn(process.execPath, ['-e', LAUNCHER, mode], { env: envFor(sock, { BIN, SOCK: sock, ...extraEnv }), stdio: ['ignore', 'ignore', 'pipe'] })
  child.ready = false
  child.stderr.on('data', (d) => { child.log += d.toString(); if (child.log.includes('ready')) child.ready = true })
  return track(child)
}
async function waitReady(child, timeoutMs = 10000) {
  const t0 = Date.now()
  while (!child.ready && child.exitCode == null && child.signalCode == null && Date.now() - t0 < timeoutMs) await sleep(25)
  return child.ready === true
}

const caseDir = (name) => { const d = join(ROOT, name); mkdirSync(d, { recursive: true }); return d }
const listen = (server, sock) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(sock, resolve) })
// 「连得上」= TCP/Unix connect 成功（有 listener 在听），不要求对方应答
const connectable = (sock) => new Promise((resolve) => {
  const c = net.createConnection(sock, () => { c.destroy(); resolve(true) })
  c.on('error', () => resolve(false))
  setTimeout(() => { c.destroy(); resolve(false) }, 2000).unref?.()
})
const listenersOn = (sock) => {
  // ss 只有 Linux 有；没有就返回 null（调用方跳过该断言，不假装通过）
  const r = spawnSync('ss', ['-xl'], { encoding: 'utf-8' })
  if (r.status !== 0 || typeof r.stdout !== 'string') return null
  return r.stdout.split('\n').filter((l) => l.includes(` ${sock} `) || l.endsWith(` ${sock}`)).length
}

// ── 场景（每条对应泄漏报告的一条验收标准） ────────────────────────────────

// 验收 1 / 6：起一个会话 → 启动器退出（正常 / SIGTERM / SIGKILL）→ 3 秒内该 socket 的 daemon 消失。
// Linux 走 PDEATHSIG，所以这里用默认配置即可；macOS 没有它，靠空闲退出兜底（见 idleExit）。
async function launcherGone(title, signal) {
  const sock = join(caseDir(`owner-${signal || 'exit'}`), 's.sock')
  const launcher = startViaLauncher(sock, {}, signal ? 'hold' : 'exit')
  if (!(await waitReady(launcher))) {
    ok(false, `${title}：启动器把 daemon 拉起来`, `launcher log: ${launcher.log}`)
    return
  }
  if (signal) launcher.kill(signal)
  await exitOf(launcher, 5000)
  // 先证明启动器「确实是这么死的」：否则 daemon 的消失可能只是启动器自己先退了，信号路径根本没走到
  const diedAsExpected = signal ? launcher.signalCode === signal : launcher.exitCode === 0
  const elapsed = await waitForGone(sock, FAST_EXIT_MS)
  ok(diedAsExpected, `${title}：启动器确实死于${signal || 'exit 0'}`, `exitCode=${launcher.exitCode} signal=${launcher.signalCode}`)
  ok(elapsed >= 0, `${title}：启动器退出后 ${FAST_EXIT_MS / 1000}s 内 daemon 消失`,
    elapsed >= 0 ? `实测 ${elapsed}ms` : `仍存活 pid ${daemonsFor(sock).join(',')}`)
  if (elapsed >= 0) ok(!existsSync(sock) && !existsSync(`${sock}.pid`), `${title}：退出时清掉自己的 socket 与 pid 文件`)
}

// 验收 3 的空闲口径：最后一个连接断开后一个空闲周期内退出；有连接在用时过了阈值也不退。
// 父进程（本测试）一直活着：把「启动者消失」这个原因排除在外，只看空闲。
async function idleExit() {
  const sock = join(caseDir('idle'), 's.sock')
  const d = startDaemon(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '1' })
  if (!(await waitForDaemon(sock))) { ok(false, '空闲退出：daemon 起得来', `stderr: ${d.log}`); return }
  const client = net.createConnection(sock)
  const connected = await new Promise((resolve) => { client.once('connect', () => resolve(true)); client.once('error', () => resolve(false)) })
  ok(connected, '空闲退出：客户端连上')
  await sleep(2500) // 阈值是 1s：连接在用时等 2.5s 必须还活着
  ok(daemonsFor(sock).length === 1, '有连接在用：过了空闲阈值也不退')
  client.destroy()
  const elapsed = await waitForGone(sock, IDLE_EXIT_MS)
  ok(elapsed >= 0, `最后一个连接断开后 ${IDLE_EXIT_MS / 1000}s 内退出`, elapsed >= 0 ? `实测 ${elapsed}ms` : '仍在运行')
  ok(!existsSync(sock) && !existsSync(`${sock}.pid`), '退出时清掉自己的 socket 与 pid 文件')
}

// 配置解析落到进程上：私有 socket 默认随用随退（10s）；显式 0 = 常驻；非法值回落默认；health 如实报告
async function defaults() {
  const dir = caseDir('defaults')
  const cases = [
    { sock: join(dir, 'd.sock'), env: {}, want: ['ephemeral', 10], title: '私有 socket 默认随用随退（10s）' },
    { sock: join(dir, 'p.sock'), env: { MALONG_PARSE_IDLE_EXIT_SECS: '0' }, want: ['persistent', 0], title: '显式 0 = 常驻' },
    { sock: join(dir, 'b.sock'), env: { MALONG_PARSE_IDLE_EXIT_SECS: 'soon' }, want: ['ephemeral', 10], title: '非法值回落默认（10s），不是崩溃也不是 0' },
  ]
  for (const c of cases) {
    c.child = startDaemon(c.sock, c.env)
    const h = await waitForDaemon(c.sock)
    const got = h ? [h.lifecycle?.mode, h.lifecycle?.idle_exit_secs] : null
    ok(h && got[0] === c.want[0] && got[1] === c.want[1], c.title, h ? `health.lifecycle=${JSON.stringify(h.lifecycle)}` : `没起来，stderr: ${c.child.log}`)
    if (c.env && Object.keys(c.env).length === 0 && h && IS_LINUX) {
      ok(h.lifecycle?.owner_pid === process.pid, 'health 报出启动者 pid', `owner_pid=${h.lifecycle?.owner_pid}，期望 ${process.pid}`)
    }
  }
  for (const c of cases) c.child.kill('SIGTERM')
  await Promise.all(cases.map((c) => exitOf(c.child, 3000)))
}

// 常驻（=0）时启动者消失也不退：0.3.39 及以前的行为必须留成一个选项。
// macOS 没有 PDEATHSIG，这一条在那里只验「不崩」。
async function persistentMode() {
  const sock = join(caseDir('persistent'), 's.sock')
  const launcher = startViaLauncher(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' }, 'exit')
  if (!(await waitReady(launcher))) { ok(false, '常驻模式：启动器把 daemon 拉起来', launcher.log); return }
  await exitOf(launcher, 5000)
  await sleep(2500)
  ok(daemonsFor(sock).length === 1, 'MALONG_PARSE_IDLE_EXIT_SECS=0：启动者退出 2.5s 后 daemon 仍在（常驻）')
  const h = await health(sock)
  ok(h?.lifecycle?.mode === 'persistent', '常驻模式如实报告', `health.lifecycle=${JSON.stringify(h?.lifecycle)}`)
  for (const pid of daemonsFor(sock)) { try { process.kill(pid, 'SIGTERM') } catch {} }
  const elapsed = await waitForGone(sock, IDLE_EXIT_MS)
  ok(elapsed >= 0, '常驻 daemon 仍能被 SIGTERM 正常收掉', elapsed >= 0 ? `实测 ${elapsed}ms` : '仍在运行')
}

// 验收 3 的另一半：rm -rf socket 所在目录 → 一个自检周期内自退。用常驻模式起：排除「空闲退出」这个原因
async function socketDirRemoved() {
  const dir = caseDir('rm')
  const sock = join(dir, 's.sock')
  const d = startDaemon(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' })
  if (!(await waitForDaemon(sock))) { ok(false, '路径被删：daemon 起得来', d.log); return }
  rmSync(dir, { recursive: true, force: true })
  // 等「进程本身」退出，不看 pid 文件：目录是测试自己删的，pid 文件跟着没了，按文件判会在没有 /proc 的平台上空过
  const t0 = Date.now()
  const code = await exitOf(d, FAST_EXIT_MS)
  const elapsed = code === null ? -1 : Date.now() - t0
  ok(code !== null, `socket 所在目录被 rm -rf 后 ${FAST_EXIT_MS / 1000}s 内自退`, elapsed >= 0 ? `实测 ${elapsed}ms` : '仍在运行（不可达孤儿）')
}

// 验收 5：任一 socket 路径上 LISTEN 恒为 1。第二个实例自己退，先启动的继续服务，pid 文件不被覆盖
async function singleInstance() {
  const sock = join(caseDir('single'), 's.sock')
  const first = startDaemon(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' })
  if (!(await waitForDaemon(sock))) { ok(false, '单实例：第一个 daemon 起得来', first.log); return }
  const second = startDaemon(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' })
  const code = await exitOf(second, 8000)
  ok(code !== null, '同一路径的第二个实例自行退出', code === null ? '8s 后仍在运行' : `exit code ${code}`)
  const living = daemonsFor(sock)
  ok(living.length === 1 && living[0] === first.pid, '同一路径只剩一个实例，且是先启动的那个', `存活 pid ${living.join(',')}，先启动 ${first.pid}`)
  const h = await health(sock)
  ok(h?.pid === first.pid, '可达的仍是先启动的实例', `health.pid=${h?.pid}`)
  ok(existsSync(`${sock}.pid`) && readFileSync(`${sock}.pid`, 'utf-8').trim() === String(first.pid), 'pid 文件没被第二个实例覆盖')
  const n = listenersOn(sock)
  if (n === null) skip('ss -xl 的 LISTEN 计数（本机没有 ss）')
  else ok(n === 1, '该路径上 LISTEN 恒为 1', `实测 ${n}`)
  first.kill('SIGTERM')
  await exitOf(first, 3000)
}

// kill -9 之后 socket / pid / lock 文件都还在：新实例必须能接管（客户端熔断重启走的就是这条路）
async function staleFilesAfterKill9() {
  const sock = join(caseDir('stale'), 's.sock')
  const first = startDaemon(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' })
  if (!(await waitForDaemon(sock))) { ok(false, '残留文件：第一个 daemon 起得来', first.log); return }
  first.kill('SIGKILL')
  await exitOf(first, 3000)
  ok(existsSync(sock) && existsSync(`${sock}.pid`), '前置：kill -9 之后 socket 与 pid 文件残留')
  const second = startDaemon(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' })
  const h = await waitForDaemon(sock)
  ok(h?.pid === second.pid, '残留文件不挡路：新实例接管同一路径', h ? `health.pid=${h.pid}，期望 ${second.pid}` : `没起来，stderr: ${second.log}`)
  second.kill('SIGTERM')
  await exitOf(second, 3000)
}

// 不抢活着的 listener：路径上是别的进程（或没持锁的旧版本实例）时，daemon 退出而不是 unlink 它的 socket。
// 0.3.39 及以前的行为是「后启动者 unlink 再 bind」，把先启动者变成不可达孤儿。
async function neverSteals() {
  const sock = join(caseDir('steal'), 's.sock')
  let foreignAccepted = 0
  const foreign = net.createServer((c) => { foreignAccepted++; c.destroy() })
  await listen(foreign, sock)
  const before = statSync(sock).ino
  const d = startDaemon(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' })
  const code = await exitOf(d, 8000)
  ok(code === 0, '路径上有活着的 listener：daemon 退出而不抢', code === null ? '8s 后仍在运行' : `exit code ${code}`)
  ok(existsSync(sock) && statSync(sock).ino === before, '别人的 socket 文件原样没动（没被 unlink）')
  // 「连得上」不够：路径被抢之后连上的是 daemon。要验的是这条连接真的落到了别人的 listener 上
  const acceptedBefore = foreignAccepted
  const reached = await connectable(sock)
  ok(reached && foreignAccepted === acceptedBefore + 1, '之后的连接落到了别人的 listener 上', `connect=${reached}，对方收到的连接数 ${foreignAccepted} → 期望 ${acceptedBefore + 1}`)
  await new Promise((r) => foreign.close(r))
  try { unlinkSync(sock) } catch {}
}

// 被顶替的孤儿让位：后继实例在同一路径重新 bind（锁文件被清掉时会发生）→ 旧实例自退，且不删后继者的 socket
async function orphanYields() {
  const sock = join(caseDir('yield'), 's.sock')
  const d = startDaemon(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' })
  if (!(await waitForDaemon(sock))) { ok(false, '让位：daemon 起得来', d.log); return }
  unlinkSync(sock)
  try { unlinkSync(`${sock}.lock`) } catch {}
  let successorAccepted = 0
  const successor = net.createServer((c) => { successorAccepted++; c.destroy() })
  await listen(successor, sock)
  const successorIno = statSync(sock).ino
  const elapsed = await waitForGone(sock, FAST_EXIT_MS)
  ok(elapsed >= 0, `被顶替的实例 ${FAST_EXIT_MS / 1000}s 内让位`, elapsed >= 0 ? `实测 ${elapsed}ms` : '仍在运行（不可达孤儿）')
  ok(existsSync(sock) && statSync(sock).ino === successorIno, '让位时不动后继者的 socket 文件')
  const reached = await connectable(sock)
  ok(reached && successorAccepted === 1, '后继者仍然连得上（连接落在它身上）', `connect=${reached}，后继者收到 ${successorAccepted} 个连接`)
  await new Promise((r) => successor.close(r))
}

// 配置错误就是配置错误：路径太长 / 目录没权限 / 父路径是普通文件 → daemon 非零退出，绝不说「已在运行」。
// 0.3.40 首版把这些归成「说不清、不许抢」并 exit 0；而真正的报错只在 main 返回 Err 时才走 stderr、
// 才进得了 parse-stderr.log——于是错误信息整条消失。旧二进制 0.3.39 在这三种情况下都是 exit 1。
async function misconfiguredPaths() {
  const dir = caseDir('badpath')
  const cases = [{ title: 'socket 路径太长', sock: join(dir, 'l'.repeat(120), 's.sock') }]
  writeFileSync(join(dir, 'afile'), 'x')
  cases.push({ title: '父路径是普通文件', sock: join(dir, 'afile', 's.sock') })
  mkdirSync(join(dir, 'locked'), { recursive: true })
  chmodSync(join(dir, 'locked'), 0o000)
  if (process.getuid?.() === 0) skip('目录无权限（root 不受权限约束，这个用例造不出来）')
  else cases.push({ title: '目录无权限', sock: join(dir, 'locked', 's.sock') })
  try {
    for (const c of cases) {
      const d = startDaemon(c.sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' })
      const code = await exitOf(d, 8000)
      const saidRunning = /already running/i.test(d.log)
      const lastLine = (d.log || '').trim().split('\n').filter(Boolean).pop() || ''
      ok(code !== null && code !== 0 && !saidRunning, `${c.title}：非零退出，且不说「已在运行」`,
        `exit=${code}${saidRunning ? '，日志却说 already running' : ''}；最后一行：${lastLine.slice(0, 110)}`)
      ok(daemonsFor(c.sock).length === 0, `${c.title}：没有留下进程`)
    }
  } finally {
    chmodSync(join(dir, 'locked'), 0o700)
  }
}

// 端到端：真实的 mcp-server.js（ensureParseService 以 detached 拉起 daemon）被 kill -TERM
async function realMcpServer() {
  const dir = caseDir('e2e')
  const sock = join(dir, 'parse.sock')
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  // macOS 没有 PDEATHSIG：靠空闲退出兜底，阈值调到 1s 才落得进同一个 3s 口径
  const extra = { MALONG_STATE_DIR: join(dir, 'state'), MALONG_NO_GIT_EXCLUDE: '1', MALONG_PARSE_BIN: BIN }
  if (!IS_LINUX) extra.MALONG_PARSE_IDLE_EXIT_SECS = '1'
  const mcp = track(spawn(process.execPath, [join(__dirname, '..', 'mcp-server.js'), '--workspace', ws], { env: envFor(sock, extra), stdio: ['ignore', 'pipe', 'pipe'], cwd: ws }))
  mcp.stderr.on('data', (d) => { mcp.log = (mcp.log + d.toString()).slice(-1500) })
  mcp.stdout.resume()
  const h = await waitForDaemon(sock, 30000)
  if (!h) { ok(false, '端到端：mcp-server 把 daemon 拉起来', `mcp stderr: ${mcp.log}`); return }
  ok(true, `端到端：mcp-server 拉起 daemon（v${h.version}，${h.lifecycle?.mode}）`)
  mcp.kill('SIGTERM')
  await exitOf(mcp, 8000)
  const elapsed = await waitForGone(sock, FAST_EXIT_MS)
  ok(elapsed >= 0, `mcp-server 被 kill -TERM 后 ${FAST_EXIT_MS / 1000}s 内其 daemon 消失`, elapsed >= 0 ? `实测 ${elapsed}ms` : `仍存活 pid ${daemonsFor(sock).join(',')}`)
}

// 报告的现场：批量 trial，每个用例一个 socket，脚手架用 kill -9 收尾。20 个并发会话 → 启动器全死后归零
async function manySessions() {
  if (!IS_LINUX) { skip('并发会话归零（依赖 PDEATHSIG；macOS 上由 10s 空闲退出兜底）'); return }
  const N = 20
  const dir = caseDir('many')
  // 阈值放大：这里验的是「启动者没了」，不是「空闲了」，别让慢机器上的启动耗时撞上空闲退出
  const sessions = Array.from({ length: N }, (_, i) => {
    const sock = join(dir, `s${i}.sock`)
    return { sock, launcher: startViaLauncher(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '60' }, 'hold') }
  })
  let ready = 0
  for (const s of sessions) if (await waitReady(s.launcher)) ready++
  ok(ready === N, `${N} 个会话各起一个 daemon`, `就绪 ${ready}/${N}`)
  // 前置：数之前启动器都还活着。启动器自己先退了的话，「恰好 N 个」和后面的「归零」都是空过的
  const holders = sessions.filter((s) => s.launcher.exitCode == null && s.launcher.signalCode == null).length
  ok(holders === N, `${N} 个启动器此刻都还活着`, `活着 ${holders}/${N}`)
  const running = daemonsUnder(dir).length
  ok(running === N, `全部在跑时恰好 ${N} 个`, `实测 ${running}`)
  for (const s of sessions) s.launcher.kill('SIGKILL')
  await Promise.all(sessions.map((s) => exitOf(s.launcher, 5000)))
  const t0 = Date.now()
  let left = daemonsUnder(dir)
  while (left.length && Date.now() - t0 < FAST_EXIT_MS) { await sleep(100); left = daemonsUnder(dir) }
  ok(left.length === 0, `${N} 个启动器全被 kill -9 后 ${FAST_EXIT_MS / 1000}s 内 daemon 归零`, `残留 ${left.length} 个（pid ${left.slice(0, 5).join(',')}），等了 ${Date.now() - t0}ms`)
}

// ── 主流程 ────────────────────────────────────────────────────────────────

// 返回 false = 二进制起不来，后面的场景无从谈起。
// 旧二进制（health 没有 lifecycle 字段）**不**在这里短路：后面的行为断言照常跑、照常红——泄漏本身就是行为。
async function probeBinary() {
  const sock = join(caseDir('probe'), 's.sock')
  const d = startDaemon(sock, { MALONG_PARSE_IDLE_EXIT_SECS: '0' })
  const h = await waitForDaemon(sock, 15000)
  if (!h) { ok(false, `daemon 起不来（${BIN}）`, `stderr: ${d.log}`); return false }
  console.log(`  daemon v${h.version}${h.lifecycle ? '' : '（早于生命周期修复：health 没有 lifecycle 字段）'}\n`)
  if (!h.lifecycle) console.error('  ⚠ 这个二进制早于 0.3.40 的生命周期修复：下面的行为断言预期会红，重新构建后应转绿\n')
  d.kill('SIGTERM')
  await exitOf(d, 3000)
  return true
}

async function cleanup() {
  for (const child of [...children]) { try { child.kill('SIGKILL') } catch {} }
  let left = daemonsUnder(ROOT)
  for (const pid of left) { try { process.kill(pid, 'SIGTERM') } catch {} }
  for (let i = 0; i < 12 && left.length; i++) { await sleep(250); left = daemonsUnder(ROOT) }
  for (const pid of left) { try { process.kill(pid, 'SIGKILL') } catch {} }
  await sleep(200)
  rmSync(ROOT, { recursive: true, force: true })
  const remain = daemonsUnder(ROOT)
  if (remain.length) ok(false, '测试自己不留 daemon', `清理后仍残留 pid ${remain.join(',')}`)
}

async function main() {
  console.log('parse daemon 生命周期（进程级，真实二进制）\n')
  if (IS_WIN) {
    console.log('  ⚠ NOT_RUN: Windows 没有 Unix socket / PDEATHSIG，daemon 走 TCP 常驻模式')
    console.log('\nparse daemon lifecycle: 0 passed, 0 failed, 1 not_run')
    process.exit(0)
  }
  if (!BIN) {
    console.error(`  ⚠ NOT_RUN: 找不到 malong-parse 二进制（找过：${BIN_CANDIDATES.join(' | ')}）`)
    console.log('\nparse daemon lifecycle: 0 passed, 0 failed, 1 not_run')
    process.exit(0)
  }
  console.log(`  binary=${BIN}`)
  mkdirSync(ROOT, { recursive: true })
  try {
    if (await probeBinary()) {
      if (IS_LINUX) {
        await launcherGone('启动器正常退出（exit 0）', null)
        await launcherGone('启动器被 kill -TERM', 'SIGTERM')
        await launcherGone('启动器被 kill -9', 'SIGKILL')
      } else {
        skip('启动者消失的快路径（PDEATHSIG 仅 Linux；macOS 由空闲退出兜底）')
      }
      await idleExit()
      await defaults()
      await persistentMode()
      await socketDirRemoved()
      await singleInstance()
      await staleFilesAfterKill9()
      await misconfiguredPaths()
      await neverSteals()
      await orphanYields()
      await realMcpServer()
      await manySessions()
    }
  } catch (e) {
    ok(false, '测试脚本自身异常', e?.stack || String(e))
  }
  await cleanup()
  console.log(`\nparse daemon lifecycle: ${pass} passed, ${fail} failed${notRun ? `, ${notRun} not_run` : ''}`)
  process.exit(fail ? 1 : 0)
}

main()
