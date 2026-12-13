// malong-dsh-bridge — LiuHe DSH adapter plugin (cordis)
// Self-contained minimal MCP stdio client: spawns mcp-server.js → registers malong__* tools →
// determines workspace_dir on every call: explicit value wins, then the last explicit
// workspace remembered for this agent's live cwd, then the live cwd itself
// (ctx.get("workingDirectory") projection — follows cd and is per-subagent; ensure() is the
// fallback, session header.cwd the last resort). Only successful explicit calls are remembered.
// Responses resolved without an explicit workspace carry workspace_source (plus
// workspace_source_debug when live-cwd resolution degraded). Responses
// resolved without an explicit workspace carry workspace_source so the model can see it.
// the tool schema marks workspace_dir optional (DSH side).
// Structured output: when content is a single text block and valid JSON, it is parsed into
// structuredContent so the model sees the object directly (including the {error:{code,message}}
// envelope) without manual JSON.parse.
// No dependency on dsh-mcp-client; does not modify dsh node_modules; dsh upgrades are safe.
// Note: does NOT import any @deepseek-ai/* package (the plugin ships with LiuHe and may not
// resolve dsh's node_modules); Config is intentionally not exported (cordis passes config
// through untouched when absent).
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { dirname, join } from "node:path"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import os from "node:os"

// 0.5.13：版本号不再硬编码（旧实现写死 "0.5.9"，每次发版都忘改 → 日志/握手版本与实际包永久漂移）。
// 优先读包内 package.json（一体包用），否则回退到 server/../package.json，最后兜底 "unknown"。
function bridgeVersion() {
  const pkgUrl = new URL("./package.json", import.meta.url)
  try {
    return JSON.parse(readFileSync(pkgUrl, "utf-8")).version || "unknown"
  } catch {
    try {
      return JSON.parse(readFileSync(new URL("./../package.json", import.meta.url), "utf-8")).version || "unknown"
    } catch {
      return "unknown"
    }
  }
}

// 0.5.13：serverPath 缺省时的回退从 reprep.sh 的字符串补丁上移到源码——
// 两种布局各自命中：一体包 <root>/server/mcp-server.js；源码树 ../mcp-server.js。
// 这让 reprep.sh 只负责复制，不再做脆弱的位置断言（旧断言在 import 行变动时就失效）。
function defaultServerPath() {
  for (const rel of ["./server/mcp-server.js", "../mcp-server.js"]) {
    try {
      const p = fileURLToPath(new URL(rel, import.meta.url))
      if (existsSync(p)) return p
    } catch {}
  }
  return null
}

export const name = "malong-dsh-bridge"

export const inject = ["tools"]

const SERVER_NAME = "malong"

// 0.5.22：DSH 默认只暴露「六合线」（graph + 状态层 = 13 个工具）——README 推荐的日常入口。
// 旧默认是 classic 全量 44 个：DSH 会话的工具清单被灌满，模型在 44 个里挑错工具。
// 宿主显式设置 MALONG_INTERFACE / MALONG_ENTRY_STATE 时以宿主为准
// （classic = 44 全量；diagnostic = 18（加 5 个分析器））。
const DEFAULT_INTERFACE = "graph"
const DEFAULT_ENTRY_STATE = "1"
const effectiveInterface = process.env.MALONG_INTERFACE || DEFAULT_INTERFACE
const effectiveEntryState = process.env.MALONG_ENTRY_STATE || DEFAULT_ENTRY_STATE

function publicToolName(rawName) {
  return `${SERVER_NAME}__${rawName}`
}

/** Output shape required by dsh tool registration (equivalent to dsh-mcp-client's createOutput, with a native text projection). */
function createOutput(rawName) {
  return {
    schema: {
      type: "object",
      properties: {
        content: { type: "array", items: {} },
        structuredContent: {},
      },
      required: ["content"],
      additionalProperties: false,
    },
    render(_args, value) {
      return [{ type: "text", text: extractText(value.content, rawName) }]
    },
  }
}

function extractText(content, rawName) {
  const parts = []
  for (const value of content) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      parts.push("[unsupported content type: unknown]")
      continue
    }
    switch (value.type) {
      case "text":
        if (value.text !== void 0) parts.push(value.text)
        break
      case "image":
        parts.push(`[image: ${value.mimeType ?? "unknown"}, content discarded]`)
        break
      case "audio":
        parts.push(`[audio: ${value.mimeType ?? "unknown"}, content discarded]`)
        break
      case "resource":
        parts.push(`[resource: ${value.resource?.uri ?? "unknown"}, content discarded]`)
        break
      default:
        parts.push("[unsupported content type]")
    }
  }
  return parts.join("\n")
}

async function apply(ctx, config) {
  const cfg = config && typeof config === "object" ? config : {}
  const serverPath = cfg.serverPath ?? defaultServerPath()
  if (typeof serverPath !== "string" || serverPath.length === 0) {
    throw new Error("malong-dsh-bridge: missing config.serverPath (absolute path to mcp-server.js; bundled layout falls back to <pkg>/server/mcp-server.js)")
  }
  const stateDir = typeof cfg.stateDir === "string" && cfg.stateDir !== "" ? cfg.stateDir : join(os.homedir(), ".local", "state", "malong-dsh")
  const timeoutMs = typeof cfg.toolCallTimeoutMs === "number" && cfg.toolCallTimeoutMs > 0 ? cfg.toolCallTimeoutMs : 300000
  const BRIDGE_VERSION = bridgeVersion()
  const logger = (msg) => process.stderr.write(`[malong-dsh-bridge] ${msg}\n`)

  mkdirSync(stateDir, { recursive: true })
  const pending = new Map()
  let seq = 0
  let child = null
  let rl = null
  let backoffMs = 1000
  let restartTimer = null
  let disposed = false

  const failFast = (reason) => {
    for (const [id, waiter] of pending) {
      pending.delete(id)
      waiter.reject(reason)
    }
  }

  const scheduleRestart = () => {
    if (disposed || restartTimer) return
    logger(`mcp-server restart scheduled in ${Math.round(backoffMs / 1000)}s (serverPath=${serverPath})`)
    restartTimer = setTimeout(async () => {
      restartTimer = null
      if (disposed) return
      const tools = await connect()
      // 仅当真正失败（且无新 child 已接管）才续调度，避免 child 存在时空转
      if (tools === null && !child) scheduleRestart()
    }, backoffMs)
    backoffMs = Math.min(backoffMs * 2, 30000)
  }

  const connect = async () => {
    if (disposed || child) return null
    // dogfood-050 r5：U 状态目录统一适配——新 mcp-server 只认 MALONG_STATE_DIR（getStateDir()，
    // 默认 ~/.config/malong），--workspace 仅作旧状态迁移源（baseDir/data/malong-mcp）。
    // 旧桥接只传 --workspace：升级到 0.5.0 代码后 DSH 状态会落进宿主共享目录与 opencode 混用。
    //
    // B8：`--max-old-space-size` 必须放在 **脚本路径之前**。node 把脚本名之后的参数
    // 全部交给脚本（process.argv），V8 完全看不到——旧写法
    //   spawn(node, [serverPath, '--workspace', ..., '--max-old-space-size=512'])
    // 里那个 512 从来没生效（实测：--max-old-space-size 出现在 argv 而不在 execArgv）。
    // 更糟的是 mcp-server 的 checkV8HeapLimit() 读 process.argv，恰好读到这串，
    // 于是日志打印 "V8 heap=512MB" —— **报告了一个实际不存在的上限**。
    // 现在放到 serverPath 之前，同时保留 argv 侧标记供 checkV8HeapLimit 识别。
    const c = spawn(process.execPath, ['--max-old-space-size=512', serverPath, "--workspace", stateDir], {
      cwd: dirname(serverPath),
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        MALONG_STATE_DIR: stateDir,
        MALONG_INTERFACE: effectiveInterface,
        MALONG_ENTRY_STATE: effectiveEntryState,
      },
    })
    child = c
    c.stderr.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        if (line.trim()) logger(`server: ${line.trim()}`)
      }
    })
    // EPIPE 吞掉记日志：child 死亡后首次 stdin.write 若不监听会以 unhandled error 崩掉 dsh 进程；
    // 管道断 = server 已死（exit 事件可能未到），顺手 failFast 堵住窗口期
    c.stdin.on("error", (err) => {
      logger(`server stdin error: ${err.code ?? err.message} (ignored)`)
      failFast(new Error("malong mcp-server connection lost; restarting — retry shortly"))
    })
    c.on("error", (err) => {
      // spawn 失败（serverPath 坏/文件缺失）：Node 只发 'error' 不发 'exit'，
      // 必须在这里清 child + 续调度，否则 watchdog 永远失效
      const wasCurrent = child === c
      child = null
      if (rl) {
        rl.close()
        rl = null
      }
      logger(`mcp-server spawn error: ${err.code ?? err.message}`)
      failFast(new Error("malong mcp-server failed to start; restarting — retry shortly"))
      if (wasCurrent) scheduleRestart()
    })
    c.on("exit", (code, signal) => {
      const wasCurrent = child === c
      child = null
      if (rl) {
        rl.close()
        rl = null
      }
      // fail-fast：pending 立即 reject，不留 300s 空挂
      failFast(new Error("malong mcp-server exited; restarting — retry shortly"))
      if (wasCurrent) {
        logger(`mcp-server exited (code=${code}, signal=${signal})`)
        scheduleRestart()
      }
    })
    rl = createInterface({ input: c.stdout })
    rl.on("line", (line) => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg.id === void 0) return
      const waiter = pending.get(msg.id)
      if (!waiter) return
      pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(msg.error.message ?? "mcp error"))
      else waiter.resolve(msg.result)
    })
    try {
      const init = await request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "malong-dsh-bridge", version: BRIDGE_VERSION },
      })
      logger(`initialized protocol=${init?.protocolVersion}`)
      const listed = await request("tools/list", {})
      const tools = Array.isArray(listed?.tools) ? listed.tools : []
      logger(`tools/list: ${tools.length} tools`)
      backoffMs = 1000
      return tools
    } catch (e) {
      logger(`connect failed: ${e.message}`)
      try { c.kill() } catch {}
      return null
    }
  }

  const request = (method, params) => {
    if (!child) return Promise.reject(new Error("malong mcp-server restarting — retry shortly"))
    return new Promise((resolve, reject) => {
      const id = String(++seq)
      pending.set(id, { resolve, reject })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`mcp ${method} timeout after ${timeoutMs}ms`))
        }
      }, timeoutMs)
    })
  }

  // 0.6.2 (R1): cordis 4 fiber unloading does not emit a "dispose" event.
  // Register cleanup as a fiber effect; ctx.effect runs the factory now and
  // calls the returned disposer on unload / hot reload / bundle removal.
  let startupSleep = null
  const sleep = (ms) => new Promise((resolve) => {
    if (disposed) { resolve(); return }
    const timer = setTimeout(() => {
      startupSleep = null
      resolve()
    }, ms)
    if (typeof timer.unref === "function") timer.unref()
    startupSleep = { timer, resolve }
  })

  let disposeOnce = false
  const disposeBridge = () => {
    if (disposeOnce) return
    disposeOnce = true
    disposed = true
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    if (startupSleep) {
      clearTimeout(startupSleep.timer)
      startupSleep.resolve()
      startupSleep = null
    }
    const c = child
    failFast(new Error("malong-dsh-bridge disposed"))
    if (!c) return
    try { c.kill("SIGTERM") } catch {}
    const killTimer = setTimeout(() => {
      if (c.exitCode === null && c.signalCode === null) {
        try { c.kill("SIGKILL") } catch {}
      }
    }, 2000)
    if (typeof killTimer.unref === "function") killTimer.unref()
  }

  if (typeof ctx.effect === "function") {
    ctx.effect(() => disposeBridge, "malong-dsh-bridge lifecycle")
  } else if (typeof ctx.on === "function") {
    // cordis v3 fallback; cordis v4 never emits a "dispose" event.
    ctx.on("dispose", disposeBridge)
  }

  // 首次连接：重试直到成功（spawn 失败 / init 超时都继续退避）
  let tools = null
  while (tools === null && !disposed) {
    tools = await connect()
    if (tools === null) {
      logger(`initial connect failed; retrying in ${Math.round(backoffMs / 1000)}s`)
      await sleep(backoffMs)
    }
  }
  if (disposed) return
  logger("bridge ready (" + tools.length + " tools, version=" + BRIDGE_VERSION + ")")

  const lastExplicitWsBySessionCwd = new Map()
  let registered = 0
  for (const tool of tools) {
    const rawName = tool.name
    let parameters = tool.inputSchema
    if (parameters && typeof parameters === "object" && parameters.properties?.workspace_dir) {
      parameters = JSON.parse(JSON.stringify(parameters))
      const prop = parameters.properties.workspace_dir
      prop.description = `${prop.description ?? ""} (DSH bridge: optional; when omitted, reuses the last explicit workspace in this session, else the session workspace)`
      const required = Array.isArray(parameters.required) ? parameters.required.filter((k) => k !== "workspace_dir") : parameters.required
      if (Array.isArray(required) && required.length === 0) delete parameters.required
      else if (Array.isArray(required)) parameters.required = required
    }
    const execute = async (args, exec) => {
      const rawArgs = typeof args === "object" && args !== null ? { ...args } : {}
      // invoke_capability nested promotion: models naturally put the inner
      // tool's workspace_dir/task_id/request_id inside args. When the top
      // level is absent, promote the nested value BEFORE the session-cwd
      // default below (explicit intent beats default); an explicit top-level
      // value is never overridden.
      if (rawName === "invoke_capability" && rawArgs.args && typeof rawArgs.args === "object") {
        for (const k of ["workspace_dir", "task_id", "request_id"]) {
          if ((rawArgs[k] === void 0 || rawArgs[k] === "") && typeof rawArgs.args[k] === "string" && rawArgs.args[k]) {
            rawArgs[k] = rawArgs.args[k]
          }
        }
      }
      // Session memory, keyed by agent + LIVE working directory.
      // 复验 P1 根因：bridge 只 inject=["tools"]，直接访问 ctx.workingDirectory 不可达，
      // ensure 分支从未运行还被 catch{} 吞掉 → 永远回落 header.cwd（创建时冻结、子 agent 继承）。
      // 修：经 ctx.get("workingDirectory")（免 inject 读取）优先取同步投影 get(session)
      // （含 cd 后已提交目录、无 fs IO），退回 ensure(agent)，再退回 header.cwd；
      // 降级原因写进 workspace_source_debug，不再静默。
      // 记忆键 = agent 身份（session id 优先）+ 活 cwd：子 agent 各自一套，不串父会话记忆。
      // 记忆只在调用成功后写入（见 request 之后），且写入前校验路径存在。
      let liveCwd = null
      let cwdDebug = null
      let wdSvc = null
      try { wdSvc = (typeof ctx?.get === "function" ? ctx.get("workingDirectory") : null) || ctx?.workingDirectory || null } catch (e) { cwdDebug = "workingDirectory service access failed: " + (e?.message || String(e)) }
      if (wdSvc && exec?.agent) {
        try { if (typeof wdSvc.get === "function") liveCwd = wdSvc.get(exec.agent.session) } catch (e) { cwdDebug = "workingDirectory.get failed: " + (e?.message || String(e)) }
        if ((typeof liveCwd !== "string" || !liveCwd) && typeof wdSvc.ensure === "function") {
          try { liveCwd = await wdSvc.ensure(exec.agent, exec.signal) } catch (e) { cwdDebug = (cwdDebug ? cwdDebug + "; " : "") + "workingDirectory.ensure failed: " + (e?.code || e?.message || String(e)) }
        }
      } else if (!wdSvc) {
        cwdDebug = cwdDebug || "workingDirectory service unavailable; falling back to session header.cwd"
      }
      const headerCwd = exec?.agent?.session?.header?.cwd
      const sessionKey = (typeof liveCwd === "string" && liveCwd) ? liveCwd : headerCwd
      if (!liveCwd && typeof headerCwd === "string" && headerCwd && !cwdDebug) cwdDebug = "live cwd unavailable; using session header.cwd"
      const hasSessionKey = typeof sessionKey === "string" && sessionKey.length > 0
      const agentKey = (typeof exec?.agent?.session?.id === "string" && exec.agent.session.id) ? "s:" + exec.agent.session.id : (exec?.agent?.id != null && exec.agent.id !== "") ? "a:" + String(exec.agent.id) : "anon"
      const memoryKey = hasSessionKey ? agentKey + "::" + sessionKey : null
      const explicitWs = (typeof rawArgs.workspace_dir === "string" && rawArgs.workspace_dir) ? rawArgs.workspace_dir : null
      let workspaceSource = explicitWs ? "explicit" : null
      if (!explicitWs && memoryKey && lastExplicitWsBySessionCwd.has(memoryKey)) {
        rawArgs.workspace_dir = lastExplicitWsBySessionCwd.get(memoryKey)
        workspaceSource = "memory"
      }
      const missing = rawArgs.workspace_dir === void 0 || rawArgs.workspace_dir === ""
      if (missing && hasSessionKey) {
        rawArgs.workspace_dir = sessionKey
        workspaceSource = "session-default"
      }
      const result = await request("tools/call", { name: rawName, arguments: rawArgs })
      // 复验 P1：只在调用成功后写记忆，且路径必须真实存在 — 一次手误的路径不再污染后续裸调用
      const rememberExplicit = (structured) => {
        if (!explicitWs || !memoryKey || !existsSync(explicitWs)) return
        if (structured && typeof structured === "object" && !Array.isArray(structured) && (structured.ok === false || structured.error != null)) return
        lastExplicitWsBySessionCwd.set(memoryKey, explicitWs)
      }
      if (!Array.isArray(result?.content)) {
        const rendered = result && "toolResult" in result ? JSON.stringify(result.toolResult) : "(no output)"
        const text = typeof rendered === "string" ? rendered : "(no output)"
        if (result?.isError === true) throw new Error(text)
        rememberExplicit(result && "toolResult" in result ? result.toolResult : undefined)
        return { content: [{ type: "text", text }] }
      }
      const text = extractText(result.content, rawName)
      if (result?.isError === true) throw new Error(text)
      const singleText = Array.isArray(result.content) && result.content.length === 1 && result.content[0]?.type === "text"
      let structuredContent
      if (singleText && typeof result.content[0].text === "string") {
        try {
          const parsed = JSON.parse(result.content[0].text)
          if (parsed !== null && (typeof parsed === "object" || typeof parsed === "number" || typeof parsed === "boolean")) {
            structuredContent = parsed
          }
        } catch {
          structuredContent = void 0
        }
      }
      // 可见性（DSH 体检 P1）：非显式解析出的 workspace 必须在响应里自报来源，
      // 否则模型拿着别的项目的 task_id 读写也看不出边界错位。
      rememberExplicit(structuredContent)
      let outContent = result.content
      if ((workspaceSource && workspaceSource !== "explicit") || cwdDebug) {
        const note = { ...(workspaceSource ? { workspace_source: workspaceSource } : {}), workspace_dir: rawArgs.workspace_dir, ...(workspaceSource === "memory" ? { remembered_for_cwd: sessionKey } : {}), ...(cwdDebug ? { workspace_source_debug: cwdDebug } : {}) }
        if (structuredContent !== void 0 && structuredContent && typeof structuredContent === "object" && !Array.isArray(structuredContent)) {
          structuredContent = { ...structuredContent, ...note }
          if (singleText) outContent = [{ type: "text", text: JSON.stringify(structuredContent) }]
        } else if (singleText && typeof result.content[0].text === "string") {
          outContent = [{ type: "text", text: result.content[0].text + "\n[bridge: workspace_dir=" + rawArgs.workspace_dir + " via " + workspaceSource + (cwdDebug ? "; " + cwdDebug : "") + "]" }]
        }
      }
      return {
        content: outContent,
        ...structuredContent !== void 0 ? { structuredContent } : {},
        ...structuredContent === void 0 && result.structuredContent !== void 0 ? { structuredContent: result.structuredContent } : {},
      }
    }
    ctx.tools.register({
      name: publicToolName(rawName),
      description: tool.description ?? "",
      parameters,
      output: createOutput(rawName),
      execute,
    })
    registered++
  }
  logger(`registered ${registered} tools (serverName=${SERVER_NAME}, interface=${effectiveInterface}, entryState=${effectiveEntryState}, stateDir=${stateDir})`)

}

export { apply }
