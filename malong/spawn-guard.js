// spawn-guard.js — R14：进程组超时杀（4 spawn 工具统一）
// 裸 execFile timeout 只杀直接子进程，孙进程（npm/go run/npx/mvn/gradle）变孤儿。
// detached:true 创建新进程组 → 超时 kill(-pid) 杀全组；3s 宽限后 SIGKILL。
// Windows：无 POSIX 进程组——shell:true 让 npm.cmd 等 shim 可执行，超时 taskkill /T 杀整树
// （注释由 Linux 项目历史继承，现平台分支已就位）
//
// 2026-12-01（自查）：Unix 改为「监督进程」模型。旧实现 detached 子进程只在超时/取消时被杀——MCP 进程
// 一旦消失（会话结束、opencode 重启 MCP、OOM kill），命令（npm test / pytest / docker …）连同孙进程
// 继续跑，成为无主重负载（AGENTS.md 的全链 OOM 教训正是这类叠加）。现在命令跑在监督进程的子进程组里，
// 父进程消失（IPC 断开）或监督进程收到 SIGTERM/SIGHUP/SIGINT 时整组收掉，3s 后 SIGKILL。
// Windows 无父死信号：保留直接 spawn + 超时 taskkill /T，另在优雅退出（process.on('exit')）时同步杀树。
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getStateDir } from './host-config.js'

// R25（批17-A，第三轮 Windows 复验实测）：裸命令名解析——CreateProcess 只能直跑 .exe/.com；
// npm 等 .cmd/.bat shim 才必须经 cmd.exe。旧实现对一切裸名走 cmd，导致 `node -e "setInterval(()=>{},1000)"`
// 的 () 被 cmd 当命令分组/重定向解析 → SyntaxError、真实 job 活不到取消。
// 解析序仿 cmd/PATH：逐目录、逐 PATHEXT；命中 com/exe → 直跑；bat/cmd → shim；未命中 → null（保留旧 cmd 报错语义）。
function winCommandKind(cmd, io = {}) {
  const exists = io.exists || existsSync
  const joinPath = io.join || join
  const dirs = ((io.path !== undefined ? io.path : process.env.PATH) || '').split(';').filter(Boolean)
  const exts = ((io.pathext !== undefined ? io.pathext : process.env.PATHEXT) || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  const isShimExt = (e) => /^\.(cmd|bat)$/i.test(e)
  const hasExt = /\.[^\\/]+$/.test(cmd)
  for (const d of dirs) {
    if (hasExt) {
      if (exists(joinPath(d, cmd))) return isShimExt(cmd.slice(cmd.lastIndexOf('.'))) ? 'shim' : 'exe'
    } else {
      for (const e of exts) {
        if (exists(joinPath(d, cmd + e))) return isShimExt(e) ? 'shim' : 'exe'
      }
    }
  }
  return null
}

// cmd.exe 参数引用：仅安全字符集免引号；其余整体双引号 + 内部 " 双写；行尾 \\ 双写
// （否则被目标程序 CRT 解析为转义引号）。注：cmd 对引号内 %VAR% 仍展开（cmd 固有行为）；
// 原生 exe 已不走此路径，shim 参数罕含 %。
const CMD_SAFE_TOKEN = /^[A-Za-z0-9_\-.,:\\/=@#+~]+$/
function winQuote(a) {
  const s = String(a)
  if (CMD_SAFE_TOKEN.test(s)) return s
  let body = s.replace(/"/g, '""')
  if (/\\$/.test(body)) body = body.replace(/\\+$/, (m) => m + m)
  return `"${body}"`
}

function wrapWin(cmd, args) {
  return { cmd: 'cmd.exe', args: ['/d', '/s', '/c', [cmd, ...(args || [])].map(winQuote).join(' ')] }
}

function winCmd(cmd, args, io) {
  // cmd.exe 本体与带路径 exe：数组 spawn 即可；带路径 .cmd/.bat 无法 CreateProcess 直跑，cmd 包一层
  if (/^cmd(\.exe)?$/i.test(cmd)) return null
  if (/[\\/]/.test(cmd)) return /\.(cmd|bat)$/i.test(cmd) ? wrapWin(cmd, args) : null
  // 裸名：解析为 exe/com → 直跑（argv 语义完整）；shim 或未命中 → cmd 包一层
  return winCommandKind(cmd, io) === 'exe' ? null : wrapWin(cmd, args)
}

export { winCmd as _winCmd, winCommandKind as _winCommandKind, winQuote as _winQuote }

// live 复验（2026-10-07，批5后）：宿主门控变量默认不泄漏进子进程——graph/diagnostic 宿主下
// code_check→npm test 的子进程若继承 MALONG_INTERFACE，malong 自身 registry 门控会把测试
// 临时工具也隐藏（test-tool-registry 0/49 假失败）。执行类工具跑的是「项目命令」，语义应与
// CI/终端一致；调用方可用 opts.env 显式覆盖回填（opt-in）。
// NODE_CHANNEL_*：本进程若被宿主以 IPC 方式 fork，子进程不该继承这条通道（Node 会误判自己是 IPC 子进程）
const HOST_GATE_ENV_KEYS = ['MALONG_INTERFACE', 'MALONG_ENTRY_STATE', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE']
function scrubHostGateEnv(src) {
  const out = { ...src }
  for (const k of HOST_GATE_ENV_KEYS) delete out[k]
  return out
}

// 监督进程源码（-e 内嵌，不新增发布文件）。协议：父 send {t:'spawn', cmd, args, stdin, shell, env, cwd}；
// 监督进程回 {t:'exit', code, signal} 或 {t:'error', ...}；父 send {t:'kill', signal}。
// 命令以 detached 拉起（自己的进程组）；父消失 / disconnect / 信号 → kill(-pid, SIGTERM)，3s 后 SIGKILL。
const SUPERVISOR_SRC = String.raw`
'use strict';
const CP = require('child_process');
let child = null;
let killing = false;
function alive() { return !!child && child.exitCode === null && child.signalCode === null; }
function killGroup(sig) {
  if (!alive()) return;
  try { process.kill(-child.pid, sig); } catch (e) { try { child.kill(sig); } catch {} }
}
function send(m, cb) {
  const done = cb || function () {};
  try { if (process.connected) { process.send(m, done); return; } } catch {}
  done();
}
function stop(sig) {
  if (killing) return;
  killing = true;
  if (!alive()) { process.exit(0); return; }
  killGroup(sig || 'SIGTERM');
  const escalate = setTimeout(function () { killGroup('SIGKILL'); }, 3000);
  if (escalate.unref) escalate.unref();
  const cap = setTimeout(function () { process.exit(0); }, 8000);
  if (cap.unref) cap.unref();
}
process.on('disconnect', function () { stop('SIGTERM'); });
['SIGTERM', 'SIGHUP', 'SIGINT'].forEach(function (s) { process.on(s, function () { stop(s); }); });
process.on('message', function (msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'kill') { if (msg.signal === 'SIGKILL') killing = true; killGroup(msg.signal); return; }
  if (msg.t !== 'spawn' || child) return;
  const env = Object.assign({}, msg.env || process.env);
  delete env.NODE_CHANNEL_FD;
  delete env.NODE_CHANNEL_SERIALIZATION_MODE;
  child = CP.spawn(msg.cmd, msg.args || [], {
    cwd: msg.cwd || process.cwd(),
    env: env,
    stdio: [msg.stdin === 'pipe' ? 'pipe' : 'ignore', 1, 2],
    detached: true,
    shell: msg.shell === true,
  });
  if (msg.stdin === 'pipe') { process.stdin.pipe(child.stdin); process.stdin.on('end', function () { try { child.stdin.end(); } catch {} }); }
  child.on('error', function (e) {
    send({ t: 'error', message: e.message, code: e.code, errno: e.errno, syscall: e.syscall, path: e.path, spawnargs: e.spawnargs },
      function () { process.exit(127); });
  });
  child.on('close', function (code, signal) {
    send({ t: 'exit', code: code, signal: signal }, function () { process.exit(code === null ? (signal ? 128 : 1) : code); });
  });
  send({ t: 'spawned', pid: child.pid, sup: process.pid });
});
`

// Windows：优雅退出时同步杀命令树（SIGKILL/崩溃无法拦截，Windows 没有等价机制）
const _activeWin = new Set()
if (process.platform === 'win32') {
  process.once('exit', () => {
    for (const pid of _activeWin) {
      try { execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 }) } catch {}
    }
  })
}

// ── 2026-12-01：无主命令组的兜底（监督进程本身被强杀时，IPC 断开这条路就不存在了）────────────
// ① 父进程还活着：监督进程没发 exit 消息就没了（定向 kill -9 / 崩溃）→ close 时核对 starttime，
//    由父进程直接收整组（SIGTERM，3s 后 SIGKILL）；
// ② 父进程也被强杀：活跃记录留在状态目录，下一个 malong 进程启动时清扫（主人 mcp_pid 已死且组长
//    仍是当初那个进程才动手）。Linux 才有 /proc/<pid>/stat 的 starttime 可核对；其他平台只走 ①。
//    清扫直接 SIGKILL：无主组已没人读输出，一次收干净，也避开短命进程里 3s 升级定时器落空。
const CAN_SWEEP = process.platform === 'linux'
const activeDir = () => join(getStateDir(), 'spawn-guard-active')
function procStartTime(pid) {
  if (!CAN_SWEEP || !pid) return null
  try {
    const s = readFileSync('/proc/' + pid + '/stat', 'utf-8')
    const rest = s.slice(s.lastIndexOf(')') + 2).split(' ')
    return rest[19] || null // field 22 = starttime（rest[0] 是 field 3 state）
  } catch { return null }
}
function recordActive(cmdPid, supPid, cmd) {
  if (!CAN_SWEEP || !cmdPid) return null
  try {
    const start = procStartTime(cmdPid)
    if (!start) return null
    const dir = activeDir()
    mkdirSync(dir, { recursive: true })
    const file = join(dir, cmdPid + '.json')
    writeFileSync(file, JSON.stringify({
      pgid: cmdPid, start_time: start, sup_pid: supPid || null,
      mcp_pid: process.pid, mcp_start: procStartTime(process.pid),
      cmd: String(cmd).slice(0, 200), started_at: new Date().toISOString(),
    }))
    return { file, start }
  } catch { return null }
}
function sweepStaleGroups() {
  if (!CAN_SWEEP) return
  let names = []
  try { names = readdirSync(activeDir()) } catch { return }
  for (const name of names) {
    const file = join(activeDir(), name)
    let rec = null
    try { rec = JSON.parse(readFileSync(file, 'utf-8')) } catch {}
    if (!rec || !rec.pgid) { try { unlinkSync(file) } catch {}; continue }
    // 主人（MCP 进程）还活着 → 不动
    if (rec.mcp_pid && rec.mcp_start && procStartTime(rec.mcp_pid) === rec.mcp_start) continue
    if (rec.start_time && procStartTime(rec.pgid) === rec.start_time) {
      try { process.kill(-rec.pgid, 'SIGKILL') } catch {}
    }
    try { unlinkSync(file) } catch {}
  }
}
if (CAN_SWEEP) {
  const t = setTimeout(() => { try { sweepStaleGroups() } catch {} }, 0)
  if (t.unref) t.unref()
}

export async function spawnWithGroup(cmd, args, opts = {}) {
  const { timeout, cwd, env, maxBuffer = 4 * 1024 * 1024, stdin = 'ignore', shell = false, signal = null, windowsVerbatimArguments = false } = opts
  const isWin = process.platform === 'win32'
  const childEnv = { ...scrubHostGateEnv(process.env), ...(env || {}) }
  return new Promise((resolve, reject) => {
    let child = null
    let exitInfo = null
    let spawnErr = null
    let cmdPid = null
    let activeRecord = null
    let supExitTimer = null
    let stdout = ''
    let stderr = ''
    let killed = false
    let aborted = false
    let truncated = false
    let settled = false
    let graceTimer = null

    const finish = (code, signal) => {
      if (settled) return
      settled = true
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null }
      resolve({
        code: exitInfo ? exitInfo.code : code,
        signal: exitInfo ? exitInfo.signal : signal,
        stdout, stderr, killed, aborted, truncated,
      })
    }
    const fail = (e) => {
      if (settled) return
      settled = true
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null }
      reject(e)
    }

    if (isWin) {
      let spawnCmd = cmd
      let spawnArgs = args || []
      if (!shell) {
        const shim = winCmd(cmd, args)
        if (shim) { spawnCmd = shim.cmd; spawnArgs = shim.args }
      }
      child = spawn(spawnCmd, spawnArgs, {
        cwd: cwd || process.cwd(),
        env: childEnv,
        stdio: [stdin, 'pipe', 'pipe'],
        shell,
        windowsHide: true,
        windowsVerbatimArguments,
        // Windows：无 POSIX 进程组——detached 会让 cmd 内 .cmd 输出丢句柄，超时杀用 taskkill /T
        detached: false,
      })
      _activeWin.add(child.pid)
    } else {
      // Unix：经监督进程拉起命令（见 SUPERVISOR_SRC）。父进程消失即整组回收，命令不会变孤儿。
      const supEnv = { ...childEnv }
      delete supEnv.NODE_OPTIONS // 监督进程只做转发：别让 --inspect-brk / --require 之类把它也挂住
      child = spawn(process.execPath, ['-e', SUPERVISOR_SRC], {
        cwd: cwd || process.cwd(),
        env: supEnv,
        stdio: [stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      })
      child.on('message', (m) => {
        if (!m || typeof m !== 'object') return
        if (m.t === 'spawned') { cmdPid = m.pid || null; activeRecord = recordActive(cmdPid, m.sup, cmd); return }
        if (m.t === 'error') { spawnErr = m; return }
        if (m.t !== 'exit') return
        exitInfo = m
        // IPC 消息可能比 close 晚一拍：close 已到但还在宽限窗口 → 立刻按真实退出信息收尾
        if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; finish(m.code, m.signal) }
      })
      try {
        child.send({ t: 'spawn', cmd, args: args || [], stdin, shell: shell === true, env: childEnv, cwd: cwd || process.cwd() })
      } catch (e) { spawnErr = { message: e.message, code: e.code } }
      // 监督进程被强杀时 'close' 会等到命令退出才触发（命令继承了 stdout/stderr 管道）——
      // 所以无主清理必须挂在 'exit' 上；给 exit 消息一个 100ms 的宽限窗口避开正常退出时的消息竞态。
      child.on('exit', () => {
        if (settled || spawnErr || exitInfo) return
        supExitTimer = setTimeout(() => { if (!settled && !exitInfo) killOrphaned() }, 100)
        if (supExitTimer.unref) supExitTimer.unref()
      })
    }

    const killGroup = (sig) => {
      if (isWin) {
        // Windows 无进程组：taskkill /T 连孙进程整树强杀。
        // 全链复核实测：taskkill 偶发被安全软件拦截（无输出、无效果）→ 超时后仍等
        // 子进程自然结束（62s）。失败时退化为直接终止子进程，至少不悬挂。
        let killedTree = false
        try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); killedTree = true } catch {}
        if (!killedTree) { try { child.kill('SIGKILL') } catch {} }
      } else if (child.connected) {
        // 监督进程持着命令的进程组：让它杀整组（SIGTERM → 3s 后 SIGKILL）
        try { child.send({ t: 'kill', signal: sig }) } catch {}
      } else {
        try { child.kill(sig) } catch {}
      }
    }

    // 监督进程被强杀/崩溃、没留下 exit 消息时：核对 starttime 后收掉命令组（父进程还活着，立即处理）
    const killOrphaned = () => {
      if (isWin || !cmdPid || !activeRecord) return
      if (CAN_SWEEP && procStartTime(cmdPid) !== activeRecord.start) return
      try { process.kill(-cmdPid, 'SIGTERM') } catch {}
      const t = setTimeout(() => {
        if (!CAN_SWEEP || procStartTime(cmdPid) === activeRecord.start) { try { process.kill(-cmdPid, 'SIGKILL') } catch {} }
      }, 3000)
      if (t.unref) t.unref()
    }

    const killTimer = timeout ? setTimeout(() => {
      killed = true
      killGroup('SIGTERM')
      setTimeout(() => killGroup('SIGKILL'), 3000).unref()
    }, timeout) : null

    // S3.2：外部取消——job 管理传入 AbortSignal；abort 即杀进程组（3s 宽限后 SIGKILL）
    const onAbort = () => {
      aborted = true
      killGroup('SIGTERM')
      setTimeout(() => killGroup('SIGKILL'), 3000).unref()
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const cleanupSignal = () => { if (signal) signal.removeEventListener('abort', onAbort) }

    child.stdout.on('data', (d) => {
      const s = d.toString()
      if (stdout.length >= maxBuffer) { truncated = true; return }
      stdout += s.slice(0, maxBuffer - stdout.length)
      if (stdout.length >= maxBuffer) truncated = true
    })
    child.stderr.on('data', (d) => {
      const s = d.toString()
      if (stderr.length >= maxBuffer) { truncated = true; return }
      stderr += s.slice(0, maxBuffer - stderr.length)
      if (stderr.length >= maxBuffer) truncated = true
    })

    child.on('error', fail)
    child.on('close', (code, signal) => {
      if (settled) return
      if (killTimer) clearTimeout(killTimer)
      cleanupSignal()
      if (isWin) _activeWin.delete(child.pid)
      const rec = activeRecord
      activeRecord = null
      if (rec) { try { unlinkSync(rec.file) } catch {} }
      if (supExitTimer) { clearTimeout(supExitTimer); supExitTimer = null }
      if (!isWin && !exitInfo && !spawnErr && cmdPid) {
        // 监督进程没报退出就没了（定向 kill -9 / 崩溃）：命令可能还在跑，父进程还在 → 核对后收整组
        killOrphaned()
      }
      if (spawnErr) {
        // 命令本身没起来（ENOENT/权限/监督进程通道断开前的 send 失败）：保留原生错误码语义
        const e = new Error(spawnErr.message || 'spawn failed')
        for (const k of ['code', 'errno', 'syscall', 'path', 'spawnargs']) if (spawnErr[k] !== undefined) e[k] = spawnErr[k]
        return fail(e)
      }
      if (isWin || exitInfo) return finish(code, signal)
      // IPC 消息可能晚于 close 一拍（监督进程先 send 再 exit）：给一个很短的宽限窗口
      graceTimer = setTimeout(() => finish(code, signal), 20)
    })
  })
}
