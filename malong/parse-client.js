// malong/parse-client.js — Rust 解析服务客户端
// 通过 Unix socket 连接到 malong-parse 守护进程
// 守护进程用法 / socket 路径 / Windows TCP 端口：见仓内 README.md（Parse daemon 段）

import net from 'node:net'
import { createHash } from 'node:crypto'
import { join, dirname } from 'node:path'
import os from 'node:os'
import { existsSync, unlinkSync, openSync, writeSync, closeSync, readFileSync, statSync, renameSync, mkdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { isInString } from './string-utils.js'

// r31：三平台支持——Unix 用 Unix socket；Windows 无 uid/无 Unix socket，走 TCP 127.0.0.1:MALONG_PORT
// （0.6.4 起：daemon 不在时客户端自动拉起，spawn 锁与 mcp-server 共用）。环境变量 MALONG_SOCKET 覆盖 Unix socket 路径。
const IS_WIN = process.platform === 'win32'
const UID = typeof process.getuid === 'function' ? process.getuid() : 0
const SOCKET_PATH = IS_WIN ? '' : (process.env.MALONG_SOCKET || `/tmp/malong-parse-${UID}.sock`)
// r8(F4)：pid 路径跟随 socket——隔离 daemon（MALONG_SOCKET）的 pid 是 {socket}.pid，
// 旧实现硬编码默认路径 → 熔断重启会 SIGKILL 无辜的生产 daemon
const PID_PATH = IS_WIN ? '' : (process.env.MALONG_SOCKET ? `${process.env.MALONG_SOCKET}.pid` : `/tmp/malong-parse-${UID}.pid`)
// 第二轮审查：重启锁与 mcp-server 的 spawn 锁统一为同一文件（socket 旁 .parse-spawn.lock，跟随 MALONG_SOCKET）——
// 旧实现 mcp-server 用 .parse-spawn.lock、parse-client 用 /tmp/malong-parse-${UID}.restart-lock，两把锁互不认，
// 并发启动时双 daemon 都能成功（Rust 端 bind 前先 unlink socket）
// 0.6.4：Windows 也要自愈——锁放用户数据目录，与 mcp-server 的 Windows 锁（r55）同一个文件，跨进程互斥。
const RESTART_LOCK = IS_WIN
  ? join(os.homedir(), '.local', 'share', 'malong', '.parse-spawn.lock')
  : join(dirname(SOCKET_PATH), '.parse-spawn.lock')
const TCP_PORT = (() => { const n = parseInt(process.env.MALONG_PORT || '31001', 10); return Number.isFinite(n) && n > 0 && n < 65536 ? n : 31001 })()

// r8(F1)：握手认证失败标记——避免 auth 失败后 1s 自动重连死循环
let _authFailed = false

function _loadAuthToken() {
  // 每次 connect 重读（daemon 重启后 token 会变）
  if (IS_WIN) return ''
  const tokenPath = `${SOCKET_PATH}.token`
  try {
    return existsSync(tokenPath) ? readFileSync(tokenPath, 'utf-8').trim() : ''
  } catch { return '' }
}

function _sendHello(token) {
  return new Promise((resolve) => {
    const id = `hello-${++_reqId}`
    const msg = JSON.stringify({ id, method: '__hello', params: { token } })
    const msgBuf = Buffer.from(msg, 'utf-8')
    const frame = Buffer.alloc(4 + msgBuf.length)
    frame.writeUInt32BE(msgBuf.length, 0)
    msgBuf.copy(frame, 4)
    const timer = setTimeout(() => { _pending.delete(id); resolve(false) }, 5000)
    _pending.set(id, {
      resolve: () => { clearTimeout(timer); resolve(true) },
      reject: () => { clearTimeout(timer); resolve(false) },
      // r9(H2)：daemon 显式拒绝 hello（AUTH_FAILED 错误帧）时旧实现 rawReject 为空 → 等满 5s 定时器才判失败，
      // 且 _processBuffer 对错误帧记 _circuitRecordSuccess 把 auth 拒绝记成「服务正常」——立即失败 + 置 authFailed
      rawReject: () => { clearTimeout(timer); _authFailed = true; resolve(false) },
      timer,
    })
    _socket.write(frame)
  })
}

function _pidLooksLikeMalong(pid) {
  // r8(F4)：pid 可能被系统复用——只在确认为 malong-parse 进程时才 SIGKILL
  if (process.platform !== 'linux') return true
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf-8')
    if (cmd.includes('malong-parse')) return true
  } catch {}
  try {
    const comm = readFileSync(`/proc/${pid}/comm`, 'utf-8')
    if (comm.trim().includes('malong-parse')) return true
  } catch {}
  return false
}

function _createConn() {
  return IS_WIN ? net.createConnection({ host: '127.0.0.1', port: TCP_PORT }) : net.createConnection(SOCKET_PATH)
}
const RESTART_LOCK_STALE_MS = 10000 // 与 mcp-server acquireSpawnLock 的 stale 阈值对齐（同文件）
const HEALTH_PROBE_TIMEOUT_MS = 8000 // r9(H3)：旧 2s ≪ 请求超时 30s——共享 daemon 排队 >2s 回帧被误判死 → 熔断 SIGKILL 健康 daemon；对齐 heartbeat 级别
// 第二轮审查：与 daemon protocol.rs 的 MAX_FRAME_SIZE 对齐（16MB）——旧 64MB 超帧被 daemon Skip 后
// 余留字节被逐帧重解析（O(n²) memmove）且请求永不回答，客户端白等 120s
const MAX_FRAME_SIZE = 16 * 1024 * 1024
const CONNECT_TIMEOUT_MS = 3000
const REQUEST_TIMEOUT_MS = 30000
const MAX_RETRIES = 2
const HEARTBEAT_INTERVAL_MS = 15000 // r9(B1)：旧 30s 恰等于服务端 READ_IDLE_TIMEOUT=30s，零裕量竞态（实测 +40ms 即被杀）→ 周期断连；减半留 2 倍裕量
const CIRCUIT_BREAKER_THRESHOLD = 3
// r52: MALONG_PARSE_BIN env 覆盖此前只在 describeConfig 生效，_startProcess 用硬编码路径 → env 覆盖静默失效且配置显示与实际运行路径不一致
// r0.4.5-post5: 统一走 parse-bin.js 共享解析（env → npm 平台包 → 包内 server/bin → ~/.local/bin → dev target）
import { resolveParseBin, resolveParseBinCandidates } from './parse-bin.js'
// 0.6.4：兜底路径在 Windows 必须带 .exe（resolveParseBin 落空时旧实现拼出无扩展名路径 → 永远 not found）
const BINARY_PATH = resolveParseBin() ?? join(os.homedir(), '.local', 'bin', 'malong-parse' + (IS_WIN ? '.exe' : ''))

// R6（0.5.14 复审修复）：解析器不可用且二进制解析为空时，错误里列出已搜位置（进 tool 回执，不再只有一句 not connected）
function parseUnavailableDetail() {
  try {
    if (resolveParseBin()) return ''
    const cands = resolveParseBinCandidates().filter(Boolean)
    return ' — malong-parse binary not found. Searched: ' + cands.join(' | ') + '. Set MALONG_PARSE_BIN (Windows: point at the .exe) or install it (~/.local/bin/malong-parse).'
  } catch { return '' }
}
const MAX_RESTART_ATTEMPTS = 3
const RESTART_COOLDOWN_MS = 10000
const RESTART_ATTEMPTS_DECAY_MS = 300000 // r9(H5)：旧 60s 衰减 + 每进程独立计数 → 二进制坏时「每 60s 复活 3 次」永续 + N 会话放大；拉长到 5min 收敛
const BUSY_RECONNECT_DELAY_MS = 5000 // r9(C1)：服务端拒绝（连接建立后被立即关闭且零数据）≠ 崩溃——5s 退避重试，不 1s 抖动
let _receivedAnyData = false // r9(C1)：本次连接是否收到过任何字节——零数据关闭 = 服务端忙拒（连接数上限），区别于中途崩溃
const MIN_DAEMON_VERSION = [0, 3, 30] // r9(B2)：协议无版本协商——新客户端 + 老 daemon 混跑（r52 已踩过）只能靠日志告警暴露，不静默

let _core = null
let _socket = null
let _connected = false
let _connecting = false
let _stopped = false
let _connectingSock = null // live 审查 K3：在途 connect 的 sock 引用（disconnect 可取消）
let _pending = new Map()
let _reqId = 0
let _buffer = Buffer.alloc(0)
let _heartbeatTimer = null
let _circuitFailures = 0
let _circuitOpen = false  // true = stop trying Rust, use builtin
let _reconnectPromise = null  // 重连期间的 Promise，用于请求排队

export const name = 'malong-parse-client'
export const version = '0.1.0'

export async function init(core) {
  _core = core
}

export async function connect() {
  if (_connected) return true
  
  // 如果正在重连，等待完成
  if (_reconnectPromise) {
    return _reconnectPromise
  }
  
  if (_connecting) {
    // 等待连接完成
    return new Promise((resolve) => {
      const check = setInterval(() => {
        if (_connected) {
          clearInterval(check)
          resolve(true)
        } else if (!_connecting) {
          clearInterval(check)
          resolve(false)
        }
      }, 50)
      setTimeout(() => {
        clearInterval(check)
        resolve(false)
      }, CONNECT_TIMEOUT_MS)
    })
  }

  _connecting = true
  
  // 创建重连 Promise，让其他请求可以等待
  _reconnectPromise = (async () => {
    try {
      // 0.6.4：Windows 也自愈，但不在连接前探活——探活会多占一次真实连接、改变
      // 「断连后单次重试」语义（test-parse-retry 实测 retried 从 1 变 3）。
      // 先直接连；只有连接失败（error 分支）才拉起 daemon 并重试。
      if (!IS_WIN && !existsSync(SOCKET_PATH)) {
        const started = await _startProcess()
        if (!started) {
          _connecting = false
          _reconnectPromise = null
          return false
        }
      }

      const result = await new Promise((resolve) => {
        const sock = _createConn()
        _connectingSock = sock
        const timer = setTimeout(() => {
          sock.destroy()
          _connectingSock = null
          _connecting = false
          _reconnectPromise = null
          resolve(false)
        }, CONNECT_TIMEOUT_MS)

        sock.on('connect', async () => {
          clearTimeout(timer)
          // live 审查 K3：disconnect 后不得复活僵尸连接（在途 connect 早于 stop 发起的窗口）
          if (_stopped) {
            sock.destroy()
            _connectingSock = null
            _connecting = false
            _reconnectPromise = null
            resolve(false)
            return
          }
          _socket = sock
          _connectingSock = null
          _setupHandlers()
          // r8(F1)：握手认证——新 daemon 有 {socket}.token 需 __hello 确认；无 token 文件（旧 daemon/测试）跳过，向后兼容
          const token = _loadAuthToken()
          if (token) {
            const helloOk = await _sendHello(token)
            if (!helloOk) {
              _authFailed = true
              _core?.log('error', '[parse-client] auth handshake failed')
              sock.destroy()
              _socket = null
              _connectingSock = null
              _connecting = false
              _reconnectPromise = null
              resolve(false)
              return
            }
          }
          _connected = true
          _connecting = false
          _reconnectPromise = null
          _authFailed = false
          _startHeartbeat()
          _circuitRecordSuccess()
          _core?.log('info', '[parse-client] connected to malong-parse')
          _preheat().catch(() => {})
          resolve(true)
        })

        sock.on('error', async (err) => {
          clearTimeout(timer)
          _connectingSock = null
          _core?.log('warn', `[parse-client] connection failed: ${err.message}`)
          // 0.6.4：Windows 无 socket 文件——连不上时才尝试拉起（共享锁内幂等），
          // 拉起成功后在本 Promise 内重连一次；失败则按原语义交回调用方。
          if (IS_WIN) {
            const started = await _startProcess()
            if (started) {
              _connecting = false
              _reconnectPromise = null
              const ok = await connect().catch(() => false)
              return resolve(ok === true)
            }
          }
          _connecting = false
          _reconnectPromise = null
          resolve(false)
        })
      })
      
      return result
    } catch (err) {
      _connecting = false
      _reconnectPromise = null
      return false
    }
  })()
  
  return _reconnectPromise
}

function _setupHandlers() {
  _socket.on('data', (chunk) => {
    _receivedAnyData = true // r9(C1)：收到过数据 = 连接真正可用（区别于服务端忙拒的零数据关闭）
    _buffer = Buffer.concat([_buffer, chunk])
    _processBuffer()
  })

  _socket.on('close', () => {
    _connected = false
    _socket = null
    _stopHeartbeat()
    _core?.log('warn', '[parse-client] connection closed')
    // 拒绝所有 pending 请求（wrapper reject 记一次熔断失败；清 timer 防 30s 后双倍计数）
    for (const [id, { reject, timer }] of _pending) {
      clearTimeout(timer)
      const err = new Error('connection closed')
      err.connectionClosed = true // dogfood ③：标记 in-flight 断连可重试（解析请求幂等）
      reject(err)
    }
    _pending.clear()
    _buffer = Buffer.alloc(0) // B2：残留半帧缓冲跨连接污染（帧中断 + 重连 = 边界错位）
    // r9(C1)：零数据关闭 = 服务端忙拒（连接数上限 16 饱和）——5s 退避重连而非 1s 抖动风暴
    const wasBusyReject = !_receivedAnyData
    _receivedAnyData = false
    if (_stopped) return // 显式 stop 后不再自愈重连（P2-A4）
    if (_authFailed) {
      // r8(F1)：auth 失败不自愈重连（token 不对重连也必然失败）——等熔断重启换新 token
      _core?.log('error', '[parse-client] auth failed, not auto-reconnecting')
      return
    }
    // auto-reconnect after 1s（忙拒 5s），设置 _reconnectPromise 让后续请求等待
    let reconnectResolve
    _reconnectPromise = new Promise((resolve) => {
      reconnectResolve = resolve
    })
    setTimeout(async () => {
      // 第二轮审查：disconnect 后已调度的重连不得复活；且必须 settle reconnect promise，否则
      // 等它的 connect() 调用永远挂起（旧实现直接 return 不 resolve）
      if (_stopped) { reconnectResolve(false); return }
      _core?.log(wasBusyReject ? 'warn' : 'info', wasBusyReject
        ? `[parse-client] server busy (connection rejected), retrying in ${BUSY_RECONNECT_DELAY_MS / 1000}s...`
        : '[parse-client] attempting reconnect...')
      _reconnectPromise = null  // 清除 promise，让 connect() 执行实际连接
      const ok = await connect()
      reconnectResolve(ok)
      if (ok) {
        _reconnectPromise = null  // 重连成功，清除 promise
      }
      // 如果重连失败，保持 _reconnectPromise 为 false，后续请求会检查并失败
    }, wasBusyReject ? BUSY_RECONNECT_DELAY_MS : 1000)
  })

  _socket.on('error', (err) => {
    _core?.log('error', `[parse-client] socket error: ${err.message}`)
  })
}

function _startHeartbeat() {
  _stopHeartbeat()
  let lastTick = Date.now()
  _heartbeatTimer = setInterval(() => {
    if (!_connected) return
    // r10(F)：心跳漂移预警——setInterval 是 JS timer，同步长操作（大文件读/同步 SQLite）会冻结事件循环，
    // 漂移 >25s（间隔 15s 的 ~1.7 倍）说明本进程在长时间阻塞 → 服务端可能已按 READ_IDLE_TIMEOUT 断链。
    // 只告警不动作（服务端空闲断链会自动重连，属已知债务）。
    const now = Date.now()
    if (now - lastTick > 25000) {
      _core?.log?.('warn', `[parse-client] event loop stalled ${Math.round((now - lastTick) / 1000)}s (sync blocking detected); daemon may have dropped the connection`)
    }
    lastTick = now
    // B7：heartbeat 不计熔断——高负载排队 >5s 是服务活着只是慢，KILL 健康进程会连带全部在途请求失败
    request('health', {}, 5000, 0, true).catch(() => {
      _core?.log('warn', '[parse-client] heartbeat failed')
    })
  }, HEARTBEAT_INTERVAL_MS)
  if (_heartbeatTimer.unref) _heartbeatTimer.unref()
}

function _stopHeartbeat() {
  if (_heartbeatTimer) {
    clearInterval(_heartbeatTimer)
    _heartbeatTimer = null
  }
}

let _restartAttempts = 0
let _lastRestartTime = 0
let _childPid = null

// 0.6.4：Windows 没有 socket 文件，就绪判据改成 TCP 可连（300ms 内连上即算起来）
function _daemonReady() {
  if (!IS_WIN) return Promise.resolve(existsSync(SOCKET_PATH))
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: TCP_PORT })
    let done = false
    const fin = (ok) => { if (done) return; done = true; clearTimeout(timer); try { sock.destroy() } catch {}; resolve(ok) }
    const timer = setTimeout(() => fin(false), 300)
    sock.on('connect', () => fin(true))
    sock.on('error', () => fin(false))
  })
}

// 重启锁是不是本进程自己持有的（_restartProcess 写的是 JSON {pid, ts}）。
// 注意同一文件也是 mcp-server 的 spawn 锁（纯文本 "pid ts"）——那不是「本进程的重启锁」：
// 启动期同一进程拿着 spawn 锁时，_startProcess 必须照旧等 socket，不能再 spawn 一个 daemon。
export function _restartLockIsMine(lockPath = RESTART_LOCK) {
  try {
    const raw = readFileSync(lockPath, 'utf-8').trim()
    let parsed = null
    try { parsed = JSON.parse(raw) } catch { return false }
    return !!parsed && parsed.pid === process.pid
  } catch { return false }
}

async function _startProcess(opts = {}) {
  const now = Date.now()
  // opts.ignoreCooldown：协调重启（_restartProcess）已确认 daemon 死活且持有跨会话锁，
  // 冷却期（防「二进制坏了还反复拉起」）由 MAX_RESTART_ATTEMPTS 兜底——否则 daemon 刚起就被杀时
  // 重启被冷却期挡下，落进 60s half-open（2026-12-01 实测 kill -9 后 68.4s 才恢复）。
  if (opts.ignoreCooldown !== true && now - _lastRestartTime < RESTART_COOLDOWN_MS) return false
  // 尝试计数时间衰减：RESTART_ATTEMPTS_DECAY_MS 无尝试后清零（A3：旧实现 3 次失败后进程存活期内永不重试）
  if (now - _lastRestartTime > RESTART_ATTEMPTS_DECAY_MS) _restartAttempts = 0
  if (_restartAttempts >= MAX_RESTART_ATTEMPTS) {
    _core?.log('error', `[parse-client] max restart attempts (${MAX_RESTART_ATTEMPTS}) reached, giving up`)
    return false
  }
  // r9(H4)：_startProcess 入口也查 RESTART_LOCK——旧实现只有 _restartProcess 拿锁，
  // 拿不到锁的会话 3s 后重连时 socket 仍缺失 → 无锁 spawn 第二个 daemon 抢同一 socket
  try { mkdirSync(dirname(RESTART_LOCK), { recursive: true }) } catch {}
  try {
    const st = statSync(RESTART_LOCK)
    // 锁是本进程自己刚拿的（_restartProcess → _startProcess）：那不是「别人在重启」，等的是永远
    // 不会出现的 socket。继续往下走，锁由调用方在 finally 里释放。
    if (Date.now() - st.mtimeMs < RESTART_LOCK_STALE_MS && !_restartLockIsMine()) {
      _core?.log('info', '[parse-client] restart already in progress, waiting for socket')
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 200))
        if (await _daemonReady()) {
          _restartAttempts = 0
          return true
        }
      }
      return false
    }
    try { unlinkSync(RESTART_LOCK) } catch {}
  } catch {}
  if (!existsSync(BINARY_PATH)) {
    _core?.log('error', `[parse-client] binary not found: ${BINARY_PATH}`)
    return false
  }
  _restartAttempts++
  _lastRestartTime = now
  _core?.log('info', `[parse-client] starting malong-parse (attempt ${_restartAttempts}/${MAX_RESTART_ATTEMPTS})...`)
  // r11(M3)：restart spawn 的 stderr 落盘（与 mcp-server 主 spawn 同语义）——崩溃/慢请求排障线索不再全丢
  let stderrFd = 'ignore'
  try {
    const dir = join(os.homedir(), '.local', 'share', 'malong')
    mkdirSync(dir, { recursive: true })
    const logPath = join(dir, 'parse-stderr.log')
    const st = statSync(logPath)
    if (st.size > 50 * 1024 * 1024) renameSync(logPath, `${logPath}.1`)
    stderrFd = openSync(logPath, 'a')
  } catch {}
  const child = spawn(BINARY_PATH, [], {
    stdio: ['ignore', 'ignore', stderrFd],
    detached: true,
    // 0.6.4：Windows 上 detached 的 console 程序会弹黑窗——隐藏之
    windowsHide: true,
  })
  // live 审查 K3：spawn 已复制 fd 给子进程，父进程必须关闭，否则每次重启泄漏一个 fd
  if (typeof stderrFd === 'number') { try { closeSync(stderrFd) } catch {} }
  _childPid = child.pid
  child.on('error', (e) => {
    // 二进制不可执行（EACCES/损坏 ELF 等）：异步错误，必须监听否则 uncaughtException 崩服务
    _core?.log('error', `[parse-client] spawn error: ${e.message}`)
  })
  child.unref()
  // wait for the daemon to be reachable (Unix: socket file; Windows: TCP)
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 200))
    if (await _daemonReady()) {
      _core?.log('info', `[parse-client] daemon ready after ${(i + 1) * 200}ms`)
      _restartAttempts = 0
      return true
    }
  }
  _core?.log('warn', `[parse-client] daemon not ready after 6s`)
  return false
}

async function _preheat() {
  const jsFixture = 'function foo() { return 1; }; class Bar { constructor() { this.x = 1 } }'
  try {
    const health = await request('health', {}, 5000, 0, true)
    const v = health?.version
    if (typeof v === 'string') {
      const parts = v.split('.').map(n => parseInt(n, 10))
      const min = MIN_DAEMON_VERSION
      if (parts.length >= 2 && parts.every(n => Number.isFinite(n))) {
        const below = parts[0] < min[0] || (parts[0] === min[0] && parts[1] < min[1]) ||
          (parts[0] === min[0] && parts[1] === min[1] && (parts[2] ?? 0) < min[2])
        if (below) _core?.log('warn', `[parse-client] daemon version ${v} < recommended ${min.join('.')} — some fixes (deep-nesting guard, socket auth) unavailable`)
      }
    }
    await request('extract_all', { source: jsFixture, ext: '.js' }, 5000)
    _core?.log('info', '[parse-client] parser pool warmed')
  } catch (e) {
    // preheat failure is non-fatal
  }
}

function _circuitRecordFailure() {
  if (_circuitOpen) return // B3：open 后不再递增/重入重启（在途请求超时反复 kill 进程）
  _circuitFailures++
  if (_circuitFailures >= CIRCUIT_BREAKER_THRESHOLD) {
    _circuitOpen = true
    _core?.log('error', `[parse-client] circuit breaker OPEN after ${_circuitFailures} failures, malong-parse unavailable`)
    if (existsSync(SOCKET_PATH)) {
      // 9（F6）：共享 daemon 多会话安全——本连接失败可能只是大请求排队慢，daemon 还活着服务其他会话。
      // 直接重启会 SIGKILL 掉所有会话的在途请求。先探活：活着→本地退避（不重启）；真无响应→协调重启（P2-A1 保留）
      _probeDaemon().then((alive) => {
        if (alive) {
          _core?.log('warn', '[parse-client] daemon alive but slow — local backoff, NOT restarting shared process')
          setTimeout(() => { _circuitOpen = false; _circuitFailures = 0; connect().catch(() => {}) }, 15000)
        } else {
          _core?.log('error', '[parse-client] daemon unresponsive — coordinated restart')
          _restartProcess().catch(() => {})
        }
      }).catch(() => _restartProcess().catch(() => {}))
    } else {
      // try half-open after 60s
      setTimeout(() => {
        _circuitOpen = false
        _circuitFailures = 0
        _core?.log('info', '[parse-client] circuit breaker half-open, retrying...')
        connect().catch(() => {})
      }, 60000)
    }
  }
}

function _circuitRecordSuccess() {
  _circuitFailures = 0
}

// 9（F6）：独立探活连接（绕过熔断、不复用可能已死的 _socket）——daemon 在 timeout 内回任意帧就算活着
function _probeDaemon(timeoutMs = HEALTH_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (!IS_WIN && !existsSync(SOCKET_PATH)) return resolve(false)
    const sock = _createConn()
    let settled = false
    const done = (ok) => { if (settled) return; settled = true; clearTimeout(timer); try { sock.destroy() } catch {}; resolve(ok) }
    const timer = setTimeout(() => done(false), timeoutMs)
    sock.on('connect', () => {
      const id = `probe-${++_reqId}`
      const msgBuf = Buffer.from(JSON.stringify({ id, method: 'health', params: {}, priority: 0 }), 'utf-8')
      const frame = Buffer.alloc(4 + msgBuf.length)
      frame.writeUInt32BE(msgBuf.length, 0)
      msgBuf.copy(frame, 4)
      let buf = Buffer.alloc(0)
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (buf.length >= 4) {
          const len = buf.readUInt32BE(0)
          if (len <= MAX_FRAME_SIZE && buf.length >= 4 + len) done(true)
        }
      })
      sock.write(frame)
    })
    sock.on('error', () => done(false))
  })
}

let _restarting = false
async function _restartProcess() {
  if (IS_WIN) {
    // 0.6.4：Windows 也自愈——没有进程组，不能安全杀「挂死但还活着」的 daemon；
    // 「不在」时按共享 spawn 锁拉起（与 mcp-server 的 Windows 启动路径同锁）。
    if (_restarting) return
    _restarting = true
    try {
      const alive = await _probeDaemon(1500)
      if (alive) {
        _core?.log('warn', '[parse-client] daemon alive but unresponsive; Windows cannot kill a process group — leaving it, retry on next request')
        _circuitOpen = false
        _circuitFailures = 0
        return
      }
      _core?.log('info', `[parse-client] daemon not running on Windows — starting ${BINARY_PATH}`)
      const ok = await _startProcess({ ignoreCooldown: true })
      _circuitOpen = false
      _circuitFailures = 0
      if (ok) {
        connect().catch(() => {})
      } else {
        setTimeout(() => {
          _circuitOpen = false
          _circuitFailures = 0
          _core?.log('info', '[parse-client] circuit breaker half-open after failed start, retrying...')
          connect().catch(() => {})
        }, 60000)
      }
    } finally {
      _restarting = false
    }
    return
  }
  if (_restarting) return // B5：进程内并发触发互斥（两个 daemon 抢同一 socket，孤儿进程泄漏）
  // 9（F7）：跨会话重启互斥——共享 daemon 可能被多会话同时熔断，只有一个执行重启，其余等待后重连，
  // 避免抢 socket / 双 spawn（crash log 见过同时间戳两个 daemon pid）。O_EXCL 拿不到锁 = 别人正在重启。
  let lockFd = null
  const tryLock = () => {
    try {
      lockFd = openSync(RESTART_LOCK, 'wx')
      writeSync(lockFd, JSON.stringify({ pid: process.pid, ts: Date.now() }))
      return true
    } catch {
      return false
    }
  }
  if (!tryLock()) {
    let stale = false
    try { stale = Date.now() - statSync(RESTART_LOCK).mtimeMs > RESTART_LOCK_STALE_MS } catch { stale = true }
    if (stale) {
      // r9(H15)：陈旧锁 unlink 非原子——两会话同时判定 stale 各自 unlink+重启 → 双 spawn；
      // unlink 后必须 CAS 重抢，抢不到 = 别人已占 → 走等待重连
      try { unlinkSync(RESTART_LOCK) } catch {}
      if (tryLock()) {
        // 抢到锁，继续
      } else {
        _core?.log('info', '[parse-client] restart lock contested; waiting then reconnect')
        setTimeout(() => { _circuitOpen = false; _circuitFailures = 0; connect().catch(() => {}) }, 3000)
        return
      }
    } else {
      _core?.log('info', '[parse-client] restart in progress elsewhere; waiting then reconnect')
      setTimeout(() => { _circuitOpen = false; _circuitFailures = 0; connect().catch(() => {}) }, 3000)
      return
    }
  }
  _restarting = true
  try {
    // 杀真实 daemon：读 pid 文件（权威来源）。共享 daemon 可能是别的会话起的 → 本会话 _childPid 为 null，
    // 旧实现只杀 _childPid 会漏杀别人起的挂死 daemon；pid 文件优先，_childPid 兜底
    let pid = NaN
    try { pid = parseInt(readFileSync(PID_PATH, 'utf-8').trim(), 10) } catch {}
    // r8(F4)：pid 可能被系统复用——确认是 malong-parse 进程才 SIGKILL，防误杀无关进程
    if (Number.isFinite(pid) && pid > 0 && _pidLooksLikeMalong(pid)) { try { process.kill(pid, 'SIGKILL') } catch {} }
    if (_childPid && _childPid !== pid) { try { process.kill(_childPid, 'SIGKILL') } catch {} }
    _childPid = null
    try { unlinkSync(SOCKET_PATH) } catch {}
    const ok = await _startProcess({ ignoreCooldown: true })
    if (ok) {
      _circuitOpen = false
      _circuitFailures = 0
      connect().catch(() => {})
    } else {
      // B3：重启失败也要调度 half-open——旧：open 后无任何路径能重置，解析功能永久不可用
      setTimeout(() => {
        _circuitOpen = false
        _circuitFailures = 0
        _core?.log('info', '[parse-client] circuit breaker half-open after failed restart, retrying...')
        connect().catch(() => {})
      }, 60000)
    }
  } finally {
    _restarting = false
    try { closeSync(lockFd) } catch {}
    try { unlinkSync(RESTART_LOCK) } catch {}
  }
}

function _processBuffer() {
  while (_buffer.length >= 4) {
    const frameLen = _buffer.readUInt32BE(0)
    // 帧长度防护（A2：损坏的超大 frameLen 会让缓冲永远等不满 → 卡死整个连接）
    if (frameLen > MAX_FRAME_SIZE) {
      _core?.log('error', `[parse-client] frame too large (${frameLen} > ${MAX_FRAME_SIZE}), resetting buffer`)
      _buffer = Buffer.alloc(0)
      return
    }
    if (_buffer.length < 4 + frameLen) break

    const payload = _buffer.slice(4, 4 + frameLen)
    _buffer = _buffer.slice(4 + frameLen)

    try {
      const response = JSON.parse(payload.toString())
      const pending = _pending.get(response.id)
      if (pending) {
        _pending.delete(response.id)
        clearTimeout(pending.timer)
        if (response.error) {
          // 业务错误（FILE_TOO_LARGE / FILE_NOT_FOUND 等）：服务本身正常——记成功（服务活着）
          // + rawReject（不记失败）。熔断只应反映「服务不可用」
          _circuitRecordSuccess()
          pending.rawReject(new Error(`${response.error.code}: ${response.error.message}`))
        } else {
          pending.resolve(response.result)
        }
      }
    } catch (err) {
      _core?.log('error', `[parse-client] parse error: ${err.message}`)
    }
  }
}

async function _requestOnce(method, params, timeoutMs = REQUEST_TIMEOUT_MS, priority = 0, noCircuitFailure = false) {
  if (_circuitOpen) {
    throw new Error('circuit breaker open')
  }

  if (!_connected) {
    // 如果正在重连，等待重连完成（最多 5 秒）
    if (_reconnectPromise) {
      const waitResult = await Promise.race([
        _reconnectPromise,
        new Promise(resolve => setTimeout(() => resolve(false), 5000))
      ])
      if (!waitResult) {
        if (!noCircuitFailure) _circuitRecordFailure()
        throw new Error('reconnect timeout (5s)')
      }
    } else {
      const ok = await connect()
      if (!ok) {
        // r52: connect 失败必须计入熔断——此前不计，stale socket（daemon 被 SIGKILL 残留）时熔断永不打开、_restartProcess（unlink socket + 重启）永不触发，解析功能永久不可用直到人工删 socket
        if (!noCircuitFailure) _circuitRecordFailure()
        throw new Error('not connected to malong-parse' + parseUnavailableDetail())
      }
    }
  }

  const id = `req-${++_reqId}`

  let frame
  const rawSource = params?.source
  if (rawSource && typeof rawSource === 'string') {
    const { source, ...restParams } = params
    const sourceBuf = Buffer.from(source, 'utf-8')
    const header = JSON.stringify({ id, method, params: { ...restParams, source_len: sourceBuf.length }, priority })
    const headerBuf = Buffer.from(header, 'utf-8')
    const totalLen = 4 + headerBuf.length + sourceBuf.length
    frame = Buffer.alloc(4 + totalLen)
    frame.writeUInt32BE(totalLen, 0)
    frame.writeUInt32BE(headerBuf.length, 4)
    headerBuf.copy(frame, 8)
    sourceBuf.copy(frame, 8 + headerBuf.length)
  } else {
    const msg = JSON.stringify({ id, method, params, priority })
    const msgBuf = Buffer.from(msg, 'utf-8')
    frame = Buffer.alloc(4 + msgBuf.length)
    frame.writeUInt32BE(msgBuf.length, 0)
    msgBuf.copy(frame, 4)
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      _pending.delete(id)
      if (!noCircuitFailure) _circuitRecordFailure()
      reject(new Error(`request timeout after ${timeoutMs}ms`))
    }, timeoutMs)

    if (!_socket) {
      clearTimeout(timer)
      _pending.delete(id)
      return reject(new Error('not connected'))
    }

    _pending.set(id, {
      resolve: (v) => { _circuitRecordSuccess(); resolve(v) },
      reject: (e) => { if (!noCircuitFailure) _circuitRecordFailure(); reject(e) },
      rawReject: reject,
      timer,
    })
    // 第二轮审查：同步 write 抛异常（write-after-destroy）必须清 pending+timer，否则残留到超时并误记熔断
    try {
      _socket.write(frame)
    } catch (e) {
      clearTimeout(timer)
      _pending.delete(id)
      reject(new Error(`write failed: ${e.message}`))
    }
  })
}

// 等重连完成（≤ms）；已在连则直接 true。返回 false = 重连失败/超时。
async function _waitForReconnect(ms) {
  if (_connected) return true
  if (_reconnectPromise) {
    const r = await Promise.race([
      _reconnectPromise,
      new Promise(res => setTimeout(() => res('timeout'), ms)),
    ])
    return r !== false && r !== 'timeout'
  }
  return await connect()
}

// dogfood ③：in-flight 断连（daemon 忙拒/重启时 close 拒掉 pending）→ 幂等解析请求
// 有界重试一次（等重连 ≤5s 后重发）；已停/鉴权失败/熔断打开/非断连错误 → 原样抛。
async function request(method, params, timeoutMs = REQUEST_TIMEOUT_MS, priority = 0, noCircuitFailure = false) {
  try {
    return await _requestOnce(method, params, timeoutMs, priority, noCircuitFailure)
  } catch (e) {
    const retryable = e?.connectionClosed === true && !_stopped && !_authFailed && !_circuitOpen
    if (!retryable) throw e
    _core?.log('info', `[parse-client] in-flight connection closed, retrying ${method} once after reconnect`)
    const ok = await _waitForReconnect(5000)
    if (!ok) throw e
    return await _requestOnce(method, params, timeoutMs, priority, noCircuitFailure)
  }
}

// ── 对外 API（对应 lang-parser.js 的方法） ──

export async function parse(source, ext) {
  // Rust 服务不返回 tree 对象，而是直接做 extract
  // 这个方法主要用于兼容性，实际应该用 extractAll
  return request('has_errors', { source, ext })
}

export async function extractAll(source, ext, filePath, workspaceRoot) {
  const params = filePath ? { file_path: filePath, ext, ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}) } : { source, ext }
  const result = await request('extract_all', params)
  const refs = result.refs.map(r => ({
    type: r.kind,
    name: r.name,
    line: r.line,
    module: r.module,
    symbols: r.symbols,
  }))
  // Rust parser 不提取动态 import('...')，JS 侧正则补充
  // 路径本身是字符串字面量（不能剥），用 isInString 校验匹配点不在字符串文本内
  if (['js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx'].includes(String(ext).replace(/^\./, ''))) {
    const dynRe = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g
    let dm
    while ((dm = dynRe.exec(source)) !== null) {
      if (isInString(source, dm.index)) continue
      const mod = dm[1]
      if (refs.some(r => r.type === 'import' && r.module === mod)) continue
      const lineNo = source.slice(0, dm.index).split('\n').length
      refs.push({ type: 'import', name: mod, line: lineNo, module: mod, symbols: [] })
    }
  }
  return {
    symbols: result.symbols.map(s => ({
      name: s.name,
      type: s.kind,
      startLine: s.start_line,
      endLine: s.end_line,
    })),
    refs,
    hasErrors: result.has_errors,
    truncated: result.truncated === true,
  }
}

export async function extractSymbols(source, ext, filePath, workspaceRoot) {
  const params = filePath ? { file_path: filePath, ext, ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}) } : { source, ext }
  const result = await request('extract_symbols', params)
  return {
    symbols: result.symbols.map(s => ({
      name: s.name,
      type: s.kind,
      startLine: s.start_line,
      endLine: s.end_line,
    })),
    imports: result.imports.map(i => ({
      target: i.target,
      kind: i.kind,
    })),
  }
}

export async function extractTopLevel(source, ext, filePath, workspaceRoot) {
  const params = filePath ? { file_path: filePath, ext, ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}) } : { source, ext }
  const result = await request('extract_top_level', params)
  return result.symbols.map(s => ({
    name: s.name,
    type: s.kind,
    line: s.start_line,
  }))
}

export async function extractReferences(source, ext, filePath, workspaceRoot) {
  const params = filePath ? { file_path: filePath, ext, ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}) } : { source, ext }
  const result = await request('extract_references', params)
  return result.refs.map(r => ({
    type: r.kind,
    name: r.name,
    line: r.line,
    module: r.module,
    symbols: r.symbols,
  }))
}

export async function hasErrors(source, ext, filePath, workspaceRoot) {
  const params = filePath ? { file_path: filePath, ext, ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}) } : { source, ext }
  const result = await request('has_errors', params)
  // r9(A1)：返回 {has_errors, truncated}——深度截断（>512）时 has_errors 保守 true + truncated 标注
  return { has_errors: result.has_errors === true, truncated: result.truncated === true }
}

export async function classifyMessage(content) {
  return request('classify_message', { content })
}

export async function computeMetrics(source, ext, filePath, workspaceRoot) {
  const params = filePath ? { file_path: filePath, ext, ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}) } : { source, ext }
  return request('compute_metrics', params)
}

export async function batchExtract(files, workspaceRoot) {
  // files: [{path, source}] or [{path, file_path}]
  const result = await request('batch_extract', { files, ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}) }, 120000, 1)  // priority=1 for batch
  return result.results.map(r => {
    if (r.error) {
      return { path: r.path, error: r.error }
    }
    return {
      path: r.path,
      symbols: r.result.symbols.map(s => ({
        name: s.name,
        type: s.kind,
        startLine: s.start_line,
        endLine: s.end_line,
      })),
      refs: r.result.refs.map(ref => ({
        type: ref.kind,
        name: ref.name,
        line: ref.line,
        module: ref.module,
        symbols: ref.symbols,
      })),
      hasErrors: r.result.has_errors,
      truncated: r.result.truncated === true,
    }
  })
}

export function describeConfig() {
  const bin = process.env.MALONG_PARSE_BIN || process.env.MALONG_PARSE_BIN_ALT || BINARY_PATH
  return IS_WIN ? `tcp=127.0.0.1:${TCP_PORT} connected=${_connected ? 'yes' : 'no'}` : `uds=${SOCKET_PATH} bin=${bin} connected=${_connected ? 'yes' : 'no'}`
}

// 7-C（专家复测 P1-B）：运行身份核验——解析出的二进制（路径/大小/sha256）+ 连接端点 +
// daemon 自报告（health RPC：version/pid/uptime/exe_path/exe_size/build_commit）。
// 旧 daemon 无 exe 字段时仍有 version/pid；未连接时 daemon=null。sha 缓存按路径失效。
let _binIdentityCache = null
export async function describeIdentity() {
  const bin = process.env.MALONG_PARSE_BIN || process.env.MALONG_PARSE_BIN_ALT || BINARY_PATH
  let size = null, sha = null
  try {
    if (!_binIdentityCache || _binIdentityCache.bin !== bin) {
      const buf = readFileSync(bin)
      _binIdentityCache = { bin, size: buf.length, sha: createHash('sha256').update(buf).digest('hex') }
    }
    size = _binIdentityCache.size
    sha = _binIdentityCache.sha
  } catch {}
  let daemon = null
  if (_connected) {
    // noCircuitFailure=true：身份探测失败不得触发熔断
    try { daemon = await request('health', {}, 5000, 0, true) } catch (e) { daemon = { error: (e && e.message) || 'health_request_failed' } }
  }
  return {
    endpoint: IS_WIN ? ('tcp=127.0.0.1:' + TCP_PORT) : ('uds=' + SOCKET_PATH),
    connected: _connected,
    resolved_bin: bin,
    resolved_bin_size: size,
    resolved_bin_sha256: sha,
    daemon,
  }
}

export async function disconnect() {
  _stopped = true
  // live 审查 K3：取消在途 connect（否则 on('connect') 仍会置 _socket/_connected 并起心跳）
  if (_connectingSock) {
    try { _connectingSock.destroy(new Error('client disconnect')) } catch {}
    _connectingSock = null
  }
  if (_socket) {
    _socket.end()
    _socket = null
    _connected = false
  }
}
