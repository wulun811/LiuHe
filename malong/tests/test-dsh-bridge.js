// test-dsh-bridge.js — DSH 桥接适配：MALONG_STATE_DIR 注入 + 默认接口档（0.5.22）
// ① 桥接 spawn mcp-server 时必须把 stateDir 以 MALONG_STATE_DIR 传给子进程——新 server 只认该 env
//   （getStateDir()，默认 ~/.config/malong），--workspace 仅作旧状态迁移源；否则 DSH 状态会落进
//   宿主共享目录与 opencode 混用（dogfood-050 r5 DSH 适配）。
// ② 0.5.22：DSH 默认只暴露「六合线」（graph + 状态层 = 13 个工具），不再灌 classic 全量 44；
//   宿主显式设置 MALONG_INTERFACE 时以宿主为准（classic 全量 44 仍可达）。
// 依赖：malong-parse 服务在跑；真实 spawn mcp-server（同 test-mcp-server 模式）。
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const imp = (p) => import(pathToFileURL(p).href)
const MALONG_DIR = join(__dirname, '..')

let pass = 0, fail = 0
function assert(cond, msg) {
  if (cond) { pass++ } else { fail++; console.error('  FAIL:', msg) }
}

const WS = join(tmpdir(), 'opencode', 'dsh-bridge-ws')
const STATE = join(tmpdir(), 'opencode', 'dsh-bridge-state')
try { rmSync(WS, { recursive: true, force: true }) } catch {}
try { rmSync(STATE, { recursive: true, force: true }) } catch {}
mkdirSync(WS, { recursive: true })
mkdirSync(STATE, { recursive: true })
writeFileSync(join(WS, 'lib.js'), 'function ping() { return 1 }\nmodule.exports = { ping }\n')

// 真 spawn mcp-server 的桥接：返回注册表与 dispose 句柄
async function runBridge(modulePath, label, extraCtx) {
  const registered = new Map()
  let disposeFn = null
  const ctx = {
    tools: { register: (def) => registered.set(def.name, def) },
    // cordis 4: fiber unload runs effect disposers; it does not emit "dispose".
    effect: (execute) => {
      disposeFn = execute()
      return disposeFn
    },
    on: (evt) => {
      if (evt === 'dispose') throw new Error('cordis 4 does not emit a dispose event; use ctx.effect')
    },
  }
  if (extraCtx) Object.assign(ctx, extraCtx)
  const bridge = modulePath.startsWith('file:') ? await import(modulePath) : await imp(modulePath)
  assert(typeof bridge.apply === 'function', label + '：bridge 导出 apply')
  let applyError = null
  try {
    await bridge.apply(ctx, {
      serverPath: join(MALONG_DIR, 'mcp-server.js'),
      stateDir: STATE,
      toolCallTimeoutMs: 120000,
    })
  } catch (e) { applyError = e }
  assert(!applyError, label + '：bridge apply 成功（' + (applyError ? applyError.message : 'ok') + '）')
  assert(typeof disposeFn === 'function', label + '：注册 effect 生命周期清理')
  return { registered, dispose: disposeFn }
}

// ── ① 默认档：六合线（graph + 状态层）= 13 个工具 ──
{
  delete process.env.MALONG_INTERFACE
  delete process.env.MALONG_ENTRY_STATE
  const { registered, dispose } = await runBridge(join(MALONG_DIR, 'dsh', 'dsh-bridge.mjs'), '默认档')
  assert(registered.size === 13, '默认只暴露六合线 13 个工具（得 ' + registered.size + '）')
  assert(registered.has('malong__code_task'), 'malong__code_task 已注册')
  assert(registered.has('malong__code_read'), 'malong__code_read 已注册')
  assert(registered.has('malong__code_patch'), 'malong__code_patch 已注册')
  assert(!registered.has('malong__reindex'), 'classic-only 的 malong__reindex 默认不再暴露')
  assert(!registered.has('malong__read_symbol'), 'classic-only 的 malong__read_symbol 默认不再暴露')
  if (dispose) dispose()
}

// ── ② 宿主显式覆盖：MALONG_INTERFACE=classic → 全量 44 仍可达 ──
{
  process.env.MALONG_INTERFACE = 'classic'
  const url = pathToFileURL(join(MALONG_DIR, 'dsh', 'dsh-bridge.mjs')).href + '?classic=1'
  const { registered, dispose } = await runBridge(url, '宿主覆盖档')
  assert(registered.size >= 40, '宿主覆盖 classic → 全量工具可达（' + registered.size + '）')
  const reindex = registered.get('malong__reindex')
  assert(!!reindex, 'malong__reindex 已注册')

  if (reindex) {
    const result = await reindex.execute({ workspace_dir: WS, blocking: true }, { agent: { session: { header: { cwd: WS } } } })
    const payload = result && result.structuredContent ? result.structuredContent : {}
    assert(!(payload && payload.error), 'reindex 执行成功（' + JSON.stringify((payload && payload.error) || 'ok') + '）')

    const hash = createHash('md5').update(resolve(WS)).digest('hex').slice(0, 12)
    const dbPath = join(STATE, 'workspaces', hash, 'code-index.db')
    assert(existsSync(dbPath), 'MALONG_STATE_DIR 生效：状态写入桥接 stateDir（' + dbPath + '）')

    // 桥接把 workspace_dir 从 required 剥离（会话工作区自动注入）
    const schema = reindex.parameters || {}
    const req = Array.isArray(schema.required) ? schema.required : []
    assert(!req.includes('workspace_dir'), 'workspace_dir 已从 required 移除')
  }
  if (dispose) dispose()
  delete process.env.MALONG_INTERFACE
}

// ── ③ DSH 摩擦修复：invoke_capability 嵌套 args.workspace_dir 在桥接层提升，优先于会话 cwd 默认 ──
{
  delete process.env.MALONG_INTERFACE
  delete process.env.MALONG_ENTRY_STATE
  const WS3 = join(tmpdir(), 'opencode', 'dsh-bridge-promote-ws')
  const OTHER = join(tmpdir(), 'opencode', 'dsh-bridge-promote-other')
  try { rmSync(WS3, { recursive: true, force: true }); rmSync(OTHER, { recursive: true, force: true }) } catch {}
  mkdirSync(WS3, { recursive: true }); mkdirSync(OTHER, { recursive: true })
  writeFileSync(join(WS3, 'todo.js'), '// TODO: promote probe\n')
  const { registered, dispose } = await runBridge(pathToFileURL(join(MALONG_DIR, 'dsh', 'dsh-bridge.mjs')).href + '?promote=1', '嵌套提升档')
  const invoke = registered.get('malong__invoke_capability')
  assert(!!invoke, '③ graph 档暴露 invoke_capability')
  if (invoke) {
    const result = await invoke.execute({ name: 'active_todos', args: { workspace_dir: WS3 } }, { agent: { session: { header: { cwd: OTHER } } } })
    const payload = result && result.structuredContent ? result.structuredContent : {}
    const inner = payload && payload.result ? payload.result : {}
    assert(inner.total_todos === 1, '③ 嵌套 args.workspace_dir 优先于会话 cwd 被提升（得 total_todos=' + inner.total_todos + '）')
    assert(payload.workspace_dir === WS3, '③ 生效工作区为嵌套值而非会话默认（得 ' + payload.workspace_dir + '）')
  }
  if (dispose) dispose()
  try { rmSync(WS3, { recursive: true, force: true }); rmSync(OTHER, { recursive: true, force: true }) } catch {}
}

// ── ④ DSH 摩擦修复：桥接按会话 cwd 记住上次显式 workspace_dir，漏传时复用（显式优先、换 cwd 不串台）──
{
  delete process.env.MALONG_INTERFACE
  delete process.env.MALONG_ENTRY_STATE
  const WS3 = join(tmpdir(), 'opencode', 'dsh-bridge-mem-ws')
  const OTHER = join(tmpdir(), 'opencode', 'dsh-bridge-mem-other')
  const OTHER2 = join(tmpdir(), 'opencode', 'dsh-bridge-mem-other2')
  try { rmSync(WS3, { recursive: true, force: true }); rmSync(OTHER, { recursive: true, force: true }); rmSync(OTHER2, { recursive: true, force: true }) } catch {}
  mkdirSync(WS3, { recursive: true }); mkdirSync(OTHER, { recursive: true }); mkdirSync(OTHER2, { recursive: true })
  writeFileSync(join(WS3, 'todo.js'), '// TODO: memory probe\n')
  const { registered, dispose } = await runBridge(pathToFileURL(join(MALONG_DIR, 'dsh', 'dsh-bridge.mjs')).href + '?mem=1', '会话记忆档')
  const invoke = registered.get('malong__invoke_capability')
  assert(!!invoke, '④ graph 档暴露 invoke_capability')
  if (invoke) {
    const call = async (args, cwd) => {
      const r = await invoke.execute(args, { agent: { session: { header: { cwd } } } })
      return r && r.structuredContent ? r.structuredContent : {}
    }
    const p1 = await call({ workspace_dir: WS3, name: 'active_todos', args: {} }, OTHER)
    assert(p1.workspace_dir === WS3, '④ 显式 workspace 生效（得 ' + p1.workspace_dir + '）')
    const p2 = await call({ name: 'active_todos', args: {} }, OTHER)
    assert(p2.workspace_dir === WS3 && p2.result?.total_todos === 1, '④ 同会话 cwd 漏传复用上次显式 workspace（得 ws=' + p2.workspace_dir + ' todos=' + p2.result?.total_todos + '）')
    const p3 = await call({ name: 'active_todos', args: {} }, OTHER2)
    assert(p3.workspace_dir === OTHER2, '④ 换会话 cwd 不串台（得 ' + p3.workspace_dir + '）')
    const p4 = await call({ workspace_dir: OTHER, name: 'active_todos', args: {} }, OTHER)
    assert(p4.workspace_dir === OTHER, '④ 显式值永远优先于记忆（得 ' + p4.workspace_dir + '）')
  }
  if (dispose) dispose()
  try { rmSync(WS3, { recursive: true, force: true }); rmSync(OTHER, { recursive: true, force: true }); rmSync(OTHER2, { recursive: true, force: true }) } catch {}
}

// ── ⑤ DSH 体检 P1：记忆键改用 workingDirectory.ensure 的活 cwd（cd 后/子 agent 不串台）──
// header.cwd 是会话创建时不可变值且子 agent 继承父会话；旧实现按它记记忆 → 子 agent 在
// 父项目里读写、根会话 cd 后仍命中旧记忆。ensure 返回 agent 当前目录（DSH bash 同款路径）。
{
  delete process.env.MALONG_INTERFACE
  delete process.env.MALONG_ENTRY_STATE
  const WS5 = join(tmpdir(), 'opencode', 'dsh-bridge-wd-ws')
  const CUR5 = join(tmpdir(), 'opencode', 'dsh-bridge-wd-cur')
  const HDR5 = join(tmpdir(), 'opencode', 'dsh-bridge-wd-hdr')
  const CUR6 = join(tmpdir(), 'opencode', 'dsh-bridge-wd-cur6')
  for (const d of [WS5, CUR5, HDR5, CUR6]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
  for (const d of [WS5, CUR5, HDR5, CUR6]) mkdirSync(d, { recursive: true })
  writeFileSync(join(WS5, 'todo.js'), '// TODO: wd probe\n')
  const liveByAgent = { 'agent-a': CUR5 }
  const fakeCtx = { workingDirectory: { ensure: async (agent) => (agent && liveByAgent[agent.id]) || null } }
  const { registered, dispose } = await runBridge(pathToFileURL(join(MALONG_DIR, 'dsh', 'dsh-bridge.mjs')).href + '?wd=1', 'workingDirectory档', fakeCtx)
  const invoke = registered.get('malong__invoke_capability')
  assert(!!invoke, '⑤ graph 档暴露 invoke_capability')
  if (invoke) {
    const execFor = (hdr) => ({ agent: { id: 'agent-a', session: { header: { cwd: hdr } } } })
    const call = async (args, exec) => {
      const r = await invoke.execute(args, exec)
      return r && r.structuredContent ? r.structuredContent : {}
    }
    const q1 = await call({ workspace_dir: WS5, name: 'active_todos', args: {} }, execFor(HDR5))
    assert(q1.workspace_dir === WS5, '⑤ 显式 workspace 生效（得 ' + q1.workspace_dir + '）')
    assert(q1.workspace_source === undefined, '⑤ 显式来源不注入 workspace_source（得 ' + JSON.stringify(q1.workspace_source) + '）')
    const q2 = await call({ name: 'active_todos', args: {} }, execFor(HDR5))
    assert(q2.workspace_dir === WS5 && q2.result?.total_todos === 1, '⑤ 活 cwd（ensure）键命中记忆，不按 header.cwd 错位（得 ws=' + q2.workspace_dir + '）')
    assert(q2.workspace_source === 'memory' && q2.remembered_for_cwd === CUR5, '⑤ 记忆命中须自报 workspace_source=memory（得 ' + JSON.stringify(q2.workspace_source) + '）')
    liveByAgent['agent-a'] = CUR6 // 模拟 cd：活 cwd 变了
    const q3 = await call({ name: 'active_todos', args: {} }, execFor(HDR5))
    assert(q3.workspace_dir === CUR6 && q3.workspace_source === 'session-default', '⑤ cd 后旧记忆失效、回落活 cwd（得 ws=' + q3.workspace_dir + ' src=' + JSON.stringify(q3.workspace_source) + '）')
  }
  if (dispose) dispose()
  for (const d of [WS5, CUR5, HDR5, CUR6]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
}

// ── ⑥ 复验 P1：记忆键 per-agent（session 身份+活 cwd）+ 只在成功后写 + ctx.get('workingDirectory') ──
// 根因：bridge 只 inject=["tools"]，ctx.workingDirectory 直达不可用、ensure 分支从未运行且被 catch 吞 →
// 永远按 header.cwd 记记忆（子 agent 继承父会话同串 → 串台）；且写记忆在校验之前，失败手误污染后续裸调用。
{
  delete process.env.MALONG_INTERFACE
  delete process.env.MALONG_ENTRY_STATE
  const WS6 = join(tmpdir(), 'opencode', 'dsh-bridge-rc-ws')
  const CUR7 = join(tmpdir(), 'opencode', 'dsh-bridge-rc-cur')
  const HDR7 = join(tmpdir(), 'opencode', 'dsh-bridge-rc-hdr')
  for (const d of [WS6, CUR7, HDR7]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
  for (const d of [WS6, CUR7, HDR7]) mkdirSync(d, { recursive: true })
  writeFileSync(join(WS6, 'todo.js'), '// TODO: recheck probe\n')
  const liveBySession = new Map()
  const wdSvc = {
    get: (session) => liveBySession.get(session) || null,
    ensure: async () => { throw Object.assign(new Error('ensure must not run when get() hits'), { code: 'X' }) },
  }
  const { registered, dispose } = await runBridge(pathToFileURL(join(MALONG_DIR, 'dsh', 'dsh-bridge.mjs')).href + '?rc=1', '复验档', { get: (name) => name === 'workingDirectory' ? wdSvc : undefined })
  const invoke = registered.get('malong__invoke_capability')
  assert(!!invoke, '⑥ graph 档暴露 invoke_capability')
  if (invoke) {
    const parentSession = { id: 'sess-parent-rc', header: { cwd: HDR7 } }
    const childSession = { id: 'sess-child-rc', header: { cwd: HDR7 } }
    liveBySession.set(parentSession, CUR7)
    liveBySession.set(childSession, CUR7)
    const execP = { agent: { session: parentSession } }
    const execC = { agent: { session: childSession } }
    const call = async (args, exec) => { const r = await invoke.execute(args, exec); return r && r.structuredContent ? r.structuredContent : {} }
    const q1 = await call({ workspace_dir: WS6, name: 'active_todos', args: {} }, execP)
    assert(q1.workspace_dir === WS6, '⑥ 父显式生效（得 ' + q1.workspace_dir + '）')
    const q2 = await call({ name: 'active_todos', args: {} }, execP)
    assert(q2.workspace_dir === WS6 && q2.workspace_source === 'memory', '⑥ 父裸调命中自己记忆（得 ' + q2.workspace_dir + '/' + q2.workspace_source + '）')
    const q3 = await call({ name: 'active_todos', args: {} }, execC)
    assert(q3.workspace_dir === CUR7 && q3.workspace_source === 'session-default', '⑥ 子 agent 同活 cwd 不串父记忆（得 ' + q3.workspace_dir + '/' + q3.workspace_source + '）')
    const BAD6 = join(tmpdir(), 'opencode', 'dsh-bridge-rc-definitely-missing')
    await call({ workspace_dir: BAD6, name: 'active_todos', args: {} }, execP)
    const q5 = await call({ name: 'active_todos', args: {} }, execP)
    assert(q5.workspace_dir === WS6 && q5.workspace_source === 'memory', '⑥ 失败手误不污染记忆（得 ' + q5.workspace_dir + '/' + q5.workspace_source + '）')
    // get() miss + ensure 抛错 → 回落 header 且 debug 可见（不再静默 catch{}）
    const orphanSession = { id: 'sess-orphan-rc', header: { cwd: HDR7 } }
    const q6 = await call({ name: 'active_todos', args: {} }, { agent: { session: orphanSession } })
    assert(q6.workspace_dir === HDR7 && typeof q6.workspace_source_debug === 'string' && q6.workspace_source_debug.includes('ensure failed'), '⑥ 活 cwd 解析失败回落 header 并自报 debug（得 ' + q6.workspace_dir + '/' + q6.workspace_source_debug + '）')
  }
  if (dispose) dispose()
  for (const d of [WS6, CUR7, HDR7]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
}

console.log('\n== test-dsh-bridge: ' + pass + ' passed, ' + fail + ' failed ==')
process.exit(fail > 0 ? 1 : 0)