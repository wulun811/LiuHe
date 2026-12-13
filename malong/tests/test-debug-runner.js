// test-debug-runner.js — debug_runner 错误分类（r41）
// 覆盖：exit 0 永不判失败（"0 failed" 总结行误报回归）/ 非零退出按文本分类 /
//       timeout 优先 / handle 端到端（全绿命令不再被标 TestFailure）
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
let pass = 0, fail = 0
function assert(cond, msg) {
  if (cond) { pass++ } else { fail++; console.error('  FAIL:', msg) }
}
const { analyzeError, handle } = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-debug-runner', 'handler.js')).href)

// ── ① exit 0 永不判失败（即使输出含 "failed"/FAILED/Error 字样）──
{
  const r = analyzeError({ stdout: '77 passed, 0 failed\n== test-journal-prune: 21 passed, 0 failed ==\n', stderr: '[code-index] incremental logs', exitCode: 0 })
  assert(r.error_type === null, `① exit 0 + "0 failed" 不判失败（得 ${r.error_type}）`)
  assert(r.exit_code === 0, '① exit_code 透传 0')
  const r2 = analyzeError({ stdout: 'FAILED: all good though', stderr: '', exitCode: 0 })
  assert(r2.error_type === null, '① exit 0 + FAILED 字样仍不判失败（exit 优先）')
  const r3 = analyzeError({ stdout: 'SyntaxError: whatever', stderr: '', exitCode: 0 })
  assert(r3.error_type === null, '① exit 0 + SyntaxError 文本也不分类（干净退出=成功）')
  // R22-fix: 成功时 suggested_action 不得再误导“Inspect error output”（冒烟实锤：exit 0 仍给失败引导）
  assert(r.suggested_action === 'Command ran successfully. Nothing to do.', `① exit 0 suggested_action 为成功文案（得 ${r.suggested_action}）`)
  const r4 = analyzeError({ stdout: 'ok', stderr: '', exitCode: 0 })
  assert(r4.suggested_action === 'Command ran successfully. Nothing to do.', '① 空输出 exit 0 同样成功文案')
}

// ── ② 非零退出按文本分类 ──
{
  const r = analyzeError({ stdout: 'tests failed', stderr: '', exitCode: 1 })
  assert(r.error_type === 'TestFailure', `② exit 1 + tests failed → TestFailure（得 ${r.error_type}）`)
  const r2 = analyzeError({ stdout: 'x', stderr: 'SyntaxError: unexpected token', exitCode: 2 })
  assert(r2.error_type === 'SyntaxError', `② exit 2 + SyntaxError → SyntaxError（得 ${r2.error_type}）`)
  const r3 = analyzeError({ stdout: '', stderr: 'AssertionError: 1 != 2', exitCode: 1 })
  assert(r3.error_type === 'AssertionError', `② AssertionError 分类（得 ${r3.error_type}）`)
  const r4 = analyzeError({ stdout: 'clean', stderr: '', exitCode: 3 })
  assert(r4.error_type === 'RuntimeError', `② 非零退出无匹配文本 → RuntimeError（得 ${r4.error_type}）`)
  assert(r4.suggested_action.includes('Inspect error output'), `② 失败路径 suggested_action 仍是错误引导（得 ${r4.suggested_action}）`)
  const r5 = analyzeError({ stdout: '', stderr: 'TypeError: boom', exitCode: 1 })
  assert(r5.suggested_action === 'Check types: confirm function call arguments and return values match signatures', '② 分类错误仍给对应 SUGGESTIONS 文案')
}

// ── ③ timeout 优先于 exit code ──
{
  const r = analyzeError({ stdout: '', stderr: '', exitCode: 0, timeout: true })
  assert(r.error_type === 'TimeoutError', '③ timeout 标志优先映射 TimeoutError')
}

// ── ④ handle 端到端：全绿命令不再被标 TestFailure（r41 复现回归） ──
{
  const ws = join(os.tmpdir(), 'opencode', 'dr-test-ws')
  mkdirSync(ws, { recursive: true })
  const isWin = process.platform === 'win32'
  // Windows 无 bash：用 cmd 内建等价命令（echo/& 重定向语义一致）
  const res = await handle({ command: isWin ? "echo 77 passed, 0 failed & echo [code-index] noise 1>&2" : "echo '77 passed, 0 failed'; echo '[code-index] noise' >&2", workspace_dir: ws }, {})
  assert(res.exit_code === 0, `④ 端到端 exit_code 0（得 ${res.exit_code}）`)
  assert(res.error_type === null, `④ 端到端全绿不再判失败（得 ${res.error_type}）`)
  assert(res.next_step === 'Command ran successfully.', '④ next_step 为成功文案')
  let bad
  if (isWin) {
    // cmd 下 node -e 引号会被 cmd 剥掉外双引号 → JS 里剩字符串字面量（exit 0 不分类）
    // script 模式走 process.execPath 参数化 spawn，无引号歧义
    writeFileSync(join(ws, 'boom.js'), "throw new TypeError('boom')\n")
    bad = await handle({ script: 'boom.js', workspace_dir: ws }, {})
    rmSync(join(ws, 'boom.js'), { force: true })
  } else {
    bad = await handle({ command: "node -e \"throw new TypeError('boom')\"", workspace_dir: ws }, {})
  }
  assert(bad.exit_code !== 0 && bad.error_type === 'TypeError', `④ 真失败仍正确分类 TypeError（得 ${bad.error_type}）`)
  try { rmSync(ws, { recursive: true, force: true }) } catch {}
}

// ── ⑤ r10e：cwd 参数——子目录脚本不必 cd 绕路径 ──
{
  const ws = join(os.tmpdir(), 'opencode', 'dr-cwd-ws')
  mkdirSync(join(ws, '0FTYcloud'), { recursive: true })
  const pwdCmd = process.platform === 'win32' ? 'echo %cd%' : 'pwd'
  // R22-㉓（mac CI 实测）：mac 上 /var → /private/var 符号链接——os.tmpdir() 返回逻辑路径，
  // 子进程 pwd 输出物理路径 → 直接比较恒不等。realpathSync 归一后再比（linux 上 /tmp 无链接，行为不变）
  const realWs = realpathSync(ws)
  const root = await handle({ command: pwdCmd, workspace_dir: ws }, {})
  assert(root.stdout.trim() === realWs, `⑤ 默认 cwd=workspace_dir（得 ${root.stdout.trim()}）`)
  const sub = await handle({ command: pwdCmd, workspace_dir: ws, cwd: '0FTYcloud' }, {})
  assert(sub.stdout.trim() === join(realWs, '0FTYcloud'), `⑤ cwd=0FTYcloud 生效（得 ${sub.stdout.trim()}）`)
  const esc = await handle({ command: 'pwd', workspace_dir: ws, cwd: '../outside' }, {})
  assert(esc.error === 'cwd_not_found', `⑤ 越界 cwd 拒绝（得 ${esc.error}）`)
  const notStr = await handle({ command: 'pwd', workspace_dir: ws, cwd: 42 }, {})
  assert(notStr.error === 'invalid_input', `⑤ 非字符串 cwd 拒绝（得 ${notStr.error}）`)
  try { rmSync(ws, { recursive: true, force: true }) } catch {}
}

// ── ⑥ dogfood-050 r3：无括号栈帧语言判定——node:internal 不得标 rs ──
{
  const r = analyzeError({ stdout: '', stderr: "TypeError: boom\n    at buildPath (/ws/src/broken.js:5:10)\n    at node:internal/main/run_main_module:36:49\n", exitCode: 1 })
  const traces = r.stack_traces || []
  const mainFrame = traces.find(t => t.file === 'node:internal/main/run_main_module')
  assert(mainFrame && mainFrame.lang === 'js', `⑥ node:internal 帧标 js（得 ${mainFrame ? mainFrame.lang : 'missing'}）`)
  const rustish = analyzeError({ stdout: '', stderr: 'x\n    at src/main.rs:10:5\n', exitCode: 1 })
  const rsFrame = (rustish.stack_traces || []).find(t => t.file === 'src/main.rs')
  assert(rsFrame && rsFrame.lang === 'rs', `⑥ .rs 无括号帧仍标 rs（得 ${rsFrame ? rsFrame.lang : 'missing'}）`)
  // 狗粮r2：V8 合成帧 [eval]/[eval]-wrapper 也是 JS（旧实现落 rs）
  const evalish = analyzeError({ stdout: '', stderr: 'Error: boom\n    at [eval]:1:7\n    at [eval]-wrapper:6:24\n', exitCode: 1 })
  const evalFrame = (evalish.stack_traces || []).find(t => t.file === '[eval]')
  assert(evalFrame && evalFrame.lang === 'js', `⑥ [eval] 合成帧标 js（得 ${evalFrame ? evalFrame.lang : 'missing'}）`)
}

// ── ⑦ DSH 体检 P2：TAP YAML 裸帧（无 at 前缀）不得标 go、行/列不得错位；stdout-only 错误 first_error 非空 ──
{
  const tap = 'TAP version 13\n  stack: |-\n    divide (file:///ws/src/math.js:13:11)\n    getActual (node:assert:609:5)\n  error: \'divide by zero\'\n'
  const r = analyzeError({ stdout: tap, stderr: '', exitCode: 1 })
  const dv = (r.stack_traces || []).find(t => t.func === 'divide')
  assert(dv && dv.lang === 'js' && dv.line === 13 && dv.col === 11, '⑦ 裸 JS 帧标 js 且 line/col 各归位（得 ' + JSON.stringify(dv) + '）')
  const ga = (r.stack_traces || []).find(t => t.func === 'getActual')
  assert(ga && ga.lang === 'js' && ga.line === 609 && ga.col === 5, '⑦ node:assert 裸帧标 js（得 ' + JSON.stringify(ga) + '）')
  assert(typeof r.first_error === 'string' && r.first_error.includes('divide by zero'), '⑦ stdout-only 错误 first_error 非空（得 ' + JSON.stringify(r.first_error) + '）')
  const go = analyzeError({ stdout: '', stderr: 'panic: x\n    main.main(/home/x/main.go:42)\n', exitCode: 2 })
  const gf = (go.stack_traces || []).find(t => t.file === '/home/x/main.go')
  assert(gf && gf.lang === 'go' && gf.line === 42, '⑦ 真 Go 位置帧仍标 go（得 ' + JSON.stringify(gf) + '）')
}

// ── ⑧ 复验 P3：first_error 是错误消息本身，不是源码上下文行 ──
{
  const r = analyzeError({ stdout: '', stderr: "  throw new Error('boom: ' + x);\n    at Object.<anonymous> (/tmp/boom.js:2:9)\nError: boom: 42\n", exitCode: 1 })
  assert(r.first_error === 'Error: boom: 42', '⑧ first_error 取 Error: 消息行（得 ' + r.first_error + '）')
  const rp = analyzeError({ stdout: '', stderr: 'Traceback (most recent call last):\n  File "x.py", line 1\nValueError: bad input\n', exitCode: 1 })
  assert(rp.first_error === 'ValueError: bad input', '⑧ Python first_error 取异常行非 Traceback 头（得 ' + rp.first_error + '）')
}

console.log(`== test-debug-runner: ${pass} passed, ${fail} failed ==`)
if (fail > 0) process.exit(1)