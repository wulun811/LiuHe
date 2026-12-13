// test-spawn-guard.js — R14 进程组杀回归
// spawnWithGroup detached:true 超时 kill(-pid) 杀全组——孙进程（bash -c 里 & 的后台）不得存活
// Windows：无进程组——超时 taskkill /T 杀树（win32 分支用 node 挂起进程等价验证）
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync, spawnSync, spawn } from 'node:child_process'
import { readFileSync, rmSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
let pass = 0
let fail = 0
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ok ${msg}`) }
  else { fail++; console.log(`  FAIL ${msg}`) }
}
// 隔离状态目录：spawn-guard 模块加载时会清扫无主命令组记录——测试不碰真实状态目录
process.env.MALONG_STATE_DIR = join(os.tmpdir(), 'opencode', 'sg-state-main')
const { spawnWithGroup } = await import(pathToFileURL(join(__dirname, '..', 'spawn-guard.js')).href)

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const isWin = process.platform === 'win32'

// ① 超时杀全组：bash -c 起孙进程 sleep 100，超时后孙进程不得存活
//    Windows 等价：node -e 挂起 60s，超时后该进程不得存活（taskkill /T 杀树）
// R22-㉓（mac/linux CI 实测）：/tmp/opencode 在 CI 干净环境不存在 → marker 写入失败。
// 统一用 os.tmpdir()/opencode 并先 mkdirSync 建目录（与 Windows 分支同构）。
{
  const markerDir = join(os.tmpdir(), 'opencode')
  try { mkdirSync(markerDir, { recursive: true }) } catch {}
  let marker, childPid
  let res
  const t0 = Date.now()
  if (isWin) {
    marker = join(markerDir, `sp-guard-${Date.now()}.pid`)
    const childScript = `const{writeFileSync}=require('fs');writeFileSync(${JSON.stringify(marker)},String(process.pid));setTimeout(()=>{},60000)`
    res = await spawnWithGroup(process.execPath, ['-e', childScript, 'x'], { timeout: 800 })
    childPid = readFileSync(marker, 'utf-8').trim()
  } else {
    marker = join(markerDir, `sp-guard-${Date.now()}.pid`)
    res = await spawnWithGroup('bash', ['-c', `sleep 100 & echo $! > ${marker}; wait`], { timeout: 800 })
    childPid = execFileSync('cat', [marker]).toString().trim()
  }
  const elapsed = Date.now() - t0
  assert(res.killed === true, `超时 killed=true（elapsed ${elapsed}ms）`)
  assert(elapsed < 10000, `超时在合理窗口内返回（${elapsed}ms）`)
  await sleep(500) // 等 kill 落地
  const alive = isWin
    ? spawnSync('tasklist', ['/fi', `PID eq ${childPid}`])
    : spawnSync('kill', ['-0', childPid])
  // R22-㉓（Windows CI 实测）：断言逻辑反了——进程被杀后 tasklist /fi 输出 "INFO: No tasks are running..."（exit 0），
  // 旧代码 !includes(...) 正好要求进程还活着 → 被杀成功反而 FAIL。修正：应断言包含 No tasks。
  if (isWin) {
    // R22-㉓（Windows CI 实测）：进程被杀后 tasklist /fi 输出 "INFO: No tasks are running..."（exit 0），
    // 旧代码 !includes(...) 正好要求进程还活着 → 被杀成功反而 FAIL。修正：应断言进程已无残留。
    // 中英文 tasklist 都含该 PID 行（若进程还在）；无匹配时只有一句提示语，不含 PID → 用 PID 出现与否判据（语言无关）
    const out = alive.stdout ? alive.stdout.toString() : ''
    const noTasks = !out.includes(String(childPid))
    assert(alive.status === 0 && noTasks, `挂起进程（pid=${childPid}）已被杀（tasklist 无残留，exit ${alive.status}）`)
  } else {
    assert(alive.status === 1, `孙进程（bash 后台 sleep 100, pid=${childPid}）已被杀（kill -0 返回 ${alive.status}）`)
  }
  try { rmSync(marker, { force: true }) } catch {}
}

// ② 正常完成：killed=false，输出收集
{
  const res = isWin
    ? await spawnWithGroup(process.execPath, ['-e', "process.stdout.write('hello')"], { timeout: 5000 })
    : await spawnWithGroup('printf', ['hello'], { timeout: 5000 })
  assert(res.killed === false && res.code === 0, `正常完成 killed=false code=0`)
  assert(res.stdout === 'hello', `stdout 收集正确（${JSON.stringify(res.stdout)}）`)
}

// ③ 命令不存在：reject（ENOENT）——Windows 下经 cmd.exe 解析，exit 1 + 提示文本（非 ENOENT reject）
{
  if (isWin) {
    const res = await spawnWithGroup('definitely_not_a_cmd_xyz', [], { timeout: 2000 }).catch(e => ({ e }))
    assert(res.code !== 0 || res.e, `命令不存在 → 非 0 退出（code=${res.code}）`)
  } else {
    let threw = false
    try { await spawnWithGroup('definitely_not_a_cmd_xyz', [], { timeout: 2000 }) } catch (e) { threw = e.code === 'ENOENT' }
    assert(threw, `命令不存在 reject ENOENT`)
  }
}

// ④ maxBuffer 限流：超量输出被截断 + truncated
{
  const res = isWin
    ? await spawnWithGroup(process.execPath, ['-e', "for(let i=0;i<5000;i++)console.log('xxxxxxxxxxxxxxxxxxxx')"], { timeout: 5000, maxBuffer: 2048 })
    : await spawnWithGroup('bash', ['-c', 'for i in $(seq 1 5000); do echo "xxxxxxxxxxxxxxxxxxxx"; done'], { timeout: 5000, maxBuffer: 2048 })
  assert(res.truncated === true, `超过 maxBuffer 标记 truncated`)
  assert(res.stdout.length <= 2048, `stdout 被限制在 maxBuffer 内（${res.stdout.length}）`)
}

// ⑤ 宿主门控 env 剥离（live 复验 2026-10-07）：默认不带 MALONG_INTERFACE/MALONG_ENTRY_STATE；
//    调用方 opts.env 显式覆盖可回填（opt-in）
{
  const savedI = process.env.MALONG_INTERFACE
  const savedS = process.env.MALONG_ENTRY_STATE
  process.env.MALONG_INTERFACE = 'graph'
  process.env.MALONG_ENTRY_STATE = '1'
  const printEnv = "console.log(JSON.stringify({ i: process.env.MALONG_INTERFACE || null, s: process.env.MALONG_ENTRY_STATE || null }))"
  let res, resOpt
  try {
    res = await spawnWithGroup(process.execPath, ['-e', printEnv], { timeout: 5000 })
    resOpt = await spawnWithGroup(process.execPath, ['-e', printEnv], { timeout: 5000, env: { MALONG_INTERFACE: 'diagnostic' } })
  } finally {
    if (savedI === undefined) delete process.env.MALONG_INTERFACE; else process.env.MALONG_INTERFACE = savedI
    if (savedS === undefined) delete process.env.MALONG_ENTRY_STATE; else process.env.MALONG_ENTRY_STATE = savedS
  }
  const d = JSON.parse(res.stdout.trim())
  assert(d.i === null && d.s === null, '默认剥离宿主门控 env（得 ' + res.stdout.trim() + '）')
  const dOpt = JSON.parse(resOpt.stdout.trim())
  assert(dOpt.i === 'diagnostic' && dOpt.s === null, 'opts.env 可显式覆盖单键（得 ' + resOpt.stdout.trim() + '）')
}

// ⑥ R25（批17-A）：Windows 裸名解析与 cmd 引用（IO 注入，Linux 可守）——
// 锁定第三轮 Windows 复验缺陷：node 必须 exe 直跑；() > {} 等元字符参数必须引号（旧实现漏引 → cmd 解析 SyntaxError）
{
  const { _winCommandKind, _winCmd, _winQuote } = await import(pathToFileURL(join(__dirname, '..', 'spawn-guard.js')).href)
  const io = (files) => ({ path: 'C:\\bin', pathext: '.EXE;.CMD', join: (d, n) => d + '\\' + n, exists: (p) => files.includes(p) })
  assert(_winCommandKind('node', io(['C:\\bin\\node.EXE'])) === 'exe', 'node.EXE → exe 直跑（不再进 cmd）')
  assert(_winCommandKind('npm', io(['C:\\bin\\npm.CMD'])) === 'shim', 'npm.CMD → shim 走 cmd')
  assert(_winCommandKind('nope', io([])) === null, '未命中 → null（cmd 兜底报错语义）')
  assert(_winCommandKind('tool.cmd', io(['C:\\bin\\tool.cmd'])) === 'shim', '带扩展名 .cmd → shim')
  assert(_winCmd('node', ['-e', 'setInterval(()=>{},1000)'], io(['C:\\bin\\node.EXE'])) === null, 'winCmd(node)=null（exe 直跑）')
  const shim = _winCmd('npm', ['run', 'build'], io(['C:\\bin\\npm.CMD']))
  assert(shim && shim.cmd === 'cmd.exe' && shim.args[3] === 'npm run build', `winCmd(npm) → cmd 包层（得 ${JSON.stringify(shim)}）`)
  assert(_winCmd('cmd.exe', []) === null && _winCmd('C:\\t\\a.exe', []) === null, 'cmd 本体/带路径 exe → 直跑')
  const pshim = _winCmd('C:\\t\\a.cmd', [])
  assert(pshim && pshim.cmd === 'cmd.exe', '带路径 .cmd → cmd 包层')
  assert(_winQuote('-e') === '-e' && _winQuote('a b') === '"a b"', '安全 token 免引号 / 空格加引号')
  assert(_winQuote('setInterval(()=>{},1000)') === '"setInterval(()=>{},1000)"', '元字符 () => {} 整体加引号（旧实现漏引号导致 cmd 解析）')
  assert(_winQuote('he said "hi"') === '"he said ""hi"""', '内部引号双写')
  assert(_winQuote('C:\\dir\\') === 'C:\\dir\\', '纯路径安全 token 免引号（行尾单反斜杠无需双写）')
  assert(_winQuote('C:\\my dir\\') === '"C:\\my dir\\\\"', '需引号时行尾反斜杠双写（防 CRT 转义引号）')
}

// ⑦ 2026-12-01 自查：父进程消失（process.exit / SIGKILL）时命令的整组必须跟着收掉。
// 旧实现只在超时/取消时杀组——MCP 进程一走，npm test / pytest 等命令连同孙进程继续跑成无主重负载。
if (!isWin) {
  const dir = join(os.tmpdir(), 'opencode')
  try { mkdirSync(dir, { recursive: true }) } catch {}
  const script = join(dir, 'sg-orphan-parent-' + Date.now() + '.mjs')
  const clientUrl = pathToFileURL(join(__dirname, '..', 'spawn-guard.js')).href
  writeFileSync(script, [
    'import { spawnWithGroup } from ' + JSON.stringify(clientUrl),
    "const mode = process.argv[2]",
    "const marker = process.argv[3]",
    "spawnWithGroup('bash', ['-c', 'sleep 300 & echo $! > \"' + marker + '\"; wait'], { timeout: 120000 }).catch(() => {})",
    "await new Promise((r) => setTimeout(r, 900))",
    "if (mode === 'exit') process.exit(0)",
    "process.kill(process.pid, 'SIGKILL')",
    '',
  ].join('\n'))
  for (const mode of ['exit', 'kill']) {
    const marker = join(dir, 'sg-orphan-' + mode + '-' + Date.now() + '.pid')
    spawnSync(process.execPath, [script, mode, marker], { stdio: 'ignore', timeout: 30000 })
    let pid = ''
    for (let i = 0; i < 20 && !pid; i++) { await sleep(100); try { pid = readFileSync(marker, 'utf-8').trim() } catch {} }
    let dead = false
    for (let i = 0; i < 40 && pid; i++) {
      if (spawnSync('kill', ['-0', pid]).status !== 0) { dead = true; break }
      await sleep(100)
    }
    assert(!!pid && dead, '父进程 ' + (mode === 'exit' ? 'process.exit' : 'SIGKILL') + ' 后孙进程被回收（pid=' + pid + '）')
    if (pid && spawnSync('kill', ['-0', pid]).status === 0) { try { process.kill(Number(pid), 'SIGKILL') } catch {} }
  }
  try { rmSync(script, { force: true }) } catch {}
} else {
  console.log('  - skip ⑦：Windows 无父死信号（仅有优雅退出钩子）')
}

// ⑧ 2026-12-01：监督进程本身被强杀时的两道兜底（Linux：/proc starttime 核对）
//   ① 父进程还活着 → close 时没收到 exit 消息 → 父进程直接收整组；
//   ② 父进程也被强杀 → 活跃记录留在状态目录，下一个 malong 进程启动时清扫。
if (isWin) {
  console.log('  - skip ⑧：Windows 无 /proc 核对与进程组')
} else if (process.platform !== 'linux') {
  // 2026-12-13 macOS CI 实测：活跃记录与清扫只在 Linux 实现（CAN_SWEEP，靠 /proc starttime
  // 核对进程身份）；macOS 没有 /proc，产品只走「父进程收组」这一条路——记录永远不会写，
  // 这两段在这里必然假红。明确跳过（不是通过），Linux CI 覆盖。
  console.log('  - skip ⑧：活跃记录/清扫只在 Linux 实现（macOS 无 /proc starttime 核对，走父进程收组）')
} else {
  const dir = join(os.tmpdir(), 'opencode')
  const script = join(dir, 'sg-kill-parent-' + Date.now() + '.mjs')
  const clientUrl = pathToFileURL(join(__dirname, '..', 'spawn-guard.js')).href
  writeFileSync(script, [
    'import { spawnWithGroup } from ' + JSON.stringify(clientUrl),
    'const marker = process.argv[2]',
    "spawnWithGroup('bash', ['-c', 'sleep 300 & echo $! > \"' + marker + '\"; wait'], { timeout: 120000 }).catch(() => {})",
    "await new Promise((r) => setTimeout(r, 60000))",
    '',
  ].join('\n'))
  const readRecord = (state) => {
    try {
      const d = join(state, 'spawn-guard-active')
      for (const f of readdirSync(d)) {
        if (!f.endsWith('.json')) continue
        try { return JSON.parse(readFileSync(join(d, f), 'utf-8')) } catch {}
      }
    } catch {}
    return null
  }
  const waitFor = async (fn, ms) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(100) }
    return null
  }
  const alivePid = (pid) => spawnSync('kill', ['-0', String(pid)]).status === 0

  // ① 父进程活着，监督进程被 SIGKILL
  {
    const state = join(dir, 'sg-state-a-' + Date.now())
    const marker = join(dir, 'sg-8a-' + Date.now() + '.pid')
    const child = spawn(process.execPath, [script, marker], { env: { ...process.env, MALONG_STATE_DIR: state }, stdio: 'ignore' })
    const rec = await waitFor(() => readRecord(state), 8000)
    const gpid = await waitFor(() => { try { return readFileSync(marker, 'utf-8').trim() } catch { return null } }, 8000)
    assert(!!rec && !!rec.sup_pid && !!gpid, '⑧a 活跃记录带 pgid/监督进程 pid，命令已起', 'rec=' + JSON.stringify(rec && { pgid: rec.pgid, sup: rec.sup_pid }) + ' gpid=' + gpid)
    if (rec && rec.sup_pid) { try { process.kill(rec.sup_pid, 'SIGKILL') } catch {} }
    const deadA = !!gpid && !!await waitFor(() => !alivePid(Number(gpid)), 6000)
    assert(deadA, '⑧a 监督进程被强杀 → 父进程立即收掉命令组（gpid=' + gpid + '）')
    const gone = await waitFor(() => !readRecord(state), 3000)
    assert(!!gone, '⑧a 正常收尾后活跃记录被删除')
    try { child.kill('SIGKILL') } catch {}
    await sleep(200)
    try { rmSync(state, { recursive: true, force: true }) } catch {}
  }

  // ② 父进程 + 监督进程都被 SIGKILL → 下次启动清扫
  {
    const state = join(dir, 'sg-state-b-' + Date.now())
    const marker = join(dir, 'sg-8b-' + Date.now() + '.pid')
    const child = spawn(process.execPath, [script, marker], { env: { ...process.env, MALONG_STATE_DIR: state }, stdio: 'ignore' })
    const rec = await waitFor(() => readRecord(state), 8000)
    const gpid = await waitFor(() => { try { return readFileSync(marker, 'utf-8').trim() } catch { return null } }, 8000)
    assert(!!rec && !!gpid, '⑧b 记录与命令已就绪', 'rec=' + JSON.stringify(rec && { pgid: rec.pgid }) + ' gpid=' + gpid)
    if (rec && rec.sup_pid) { try { process.kill(rec.sup_pid, 'SIGKILL') } catch {} }
    try { child.kill('SIGKILL') } catch {}
    await sleep(500)
    assert(!!gpid && alivePid(Number(gpid)), '⑧b 无人看管时命令仍在跑（基线：证明兜底不是多余）')
    // 新进程 import spawn-guard → 模块加载即清扫
    const sweep = spawnSync(process.execPath, ['-e', 'import(' + JSON.stringify(clientUrl) + ').then(() => setTimeout(() => {}, 400))'], { env: { ...process.env, MALONG_STATE_DIR: state }, timeout: 15000 })
    const deadB = !!gpid && !!await waitFor(() => !alivePid(Number(gpid)), 5000)
    assert(deadB, '⑧b 下一个 malong 进程启动后清扫掉无主命令组（gpid=' + gpid + '，sweep exit=' + sweep.status + '）')
    if (!deadB && gpid) { try { process.kill(-Number(gpid), 'SIGKILL') } catch {} }
    try { rmSync(state, { recursive: true, force: true }) } catch {}
  }
  try { rmSync(script, { force: true }) } catch {}
}

console.log(`== test-spawn-guard: ${pass} passed, ${fail} failed ==`)
process.exit(fail > 0 ? 1 : 0)
