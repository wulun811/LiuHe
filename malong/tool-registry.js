// 六合工具集 — 工具注册中心
// 自动发现 tools/*/manifest.json，动态加载 handler
// 详见：PROTOCOL.md §工具注册协议

import { readdirSync, readFileSync, existsSync, appendFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gateReason } from './workflow/public-catalog.js'
import { readonlyViolationForTool, readonlyError } from './workflow/readonly.js'
import { normalizeErrorCode } from './tools/entry-shared.js'


const __dirname = dirname(fileURLToPath(import.meta.url))

// r34：导出供单测（原为模块私有，行为不变）
export function extractMetrics(name, result) {
  if (!result || result.error) return undefined
  const m = {}
  switch (name) {
    case 'read_outline':
      if (result.lines && result.tokens_estimate) m.tokens_saved = Math.max(0, result.lines * 12 - result.tokens_estimate)
      break
    case 'repo_map':
      if (result.tokens) m.tokens_served = result.tokens
      break
    case 'impact_analysis':
      if (result.caller_count) m.reads_saved = (result.caller_count.direct || 0) + (result.caller_count.indirect || 0)
      break
    case 'call_chain':
      m.reads_saved = (result.callers?.length || 0) + (result.callees?.length || 0)
      break
    case 'trace_symbol':
      m.searches_saved = result.direct_references?.length || 0
      break
    case 'fix_imports':
      m.issues_caught = result.issues?.length || 0
      break
    case 'guard_patterns':
      m.issues_caught = result.violations?.length || 0
      break
    case 'naming_consistency':
      m.issues_caught = result.issues?.length || 0
      break
    case 'dependency_gatekeeper':
      m.issues_caught = result.issues?.length || 0
      break
    case 'edit_collision_guard':
      if (result.status === 'modified_since_read') m.collisions_detected = 1
      break
    case 'edit_transaction':
      if (result.status === 'rolled_back') m.rollbacks = 1
      break
    case 'inspect':
      m.reads_saved = 2
      break
    case 'rename_symbol':
      if (result.total_edits) m.edits_automated = result.total_edits
      break
    case 'find_tests':
      m.searches_saved = (result.by_convention?.length || 0) + (result.by_import?.length || 0)
      break
    case 'active_todos':
      m.issues_caught = result.total_todos || 0
      break
    case 'exception_guard':
      m.issues_caught = result.summary?.issues_found || 0
      break
    case 'config_drift':
      m.issues_caught = result.summary?.drifts_found || 0
      break
    case 'sweep_dead_code':
      m.issues_caught = (result.summary?.unused_imports || 0) + (result.summary?.unused_functions || 0) + (result.summary?.orphan_files || 0)
      break
    case 'sandbox_validate':
      if (!result.valid) m.issues_caught = result.summary?.errors || 0
      break
    case 'mock_sync':
      m.issues_caught = result.summary?.mismatches_found || 0
      break
    case 'test_bridge':
      if (result.action === 'run' && result.summary) m.tests_verified = result.summary.total || 0
      break
  }
  return Object.keys(m).length > 0 ? m : undefined
}

import { ensureStateDir, resolveStateFile } from './host-config.js'

function getUsagePath() {
  ensureStateDir()
  return resolveStateFile('malong-usage.jsonl')
}

class ToolRegistry {
  constructor(toolsDir, options = {}) {
    this.toolsDir = toolsDir || join(__dirname, 'tools')
    this.tools = new Map()
    this.hidden = [] // LH-007：被门控隐藏的工具 {name, reason}——供 mcp-server 显式拒绝时归因
    this._handlerMtimes = new Map() // R13: ESM 热更新检测——handler 磁盘 mtime
    this.log = options.log || ((level, msg) => process.stderr.write(`[registry] [${level}] ${msg}\n`))
    // r34：usagePath 可注入（测试隔离）；r37：默认走 ~/.config/malong（host-config）
    this._usagePath = options.usagePath || null
    // r42：dependencies 声明式校验结果（loadAll 后填充）
    this.dependencyIssues = []
  }

  async loadAll() {
    if (!existsSync(this.toolsDir)) {
      this.log('warn', `tools directory not found: ${this.toolsDir}`)
      return
    }

    const entries = readdirSync(this.toolsDir, { withFileTypes: true })
    let loaded = 0
    this.hidden = []

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!entry.name.startsWith('tool-')) continue

      const toolDir = join(this.toolsDir, entry.name)
      const manifestPath = join(toolDir, 'manifest.json')

      if (!existsSync(manifestPath)) {
        this.log('warn', `${entry.name}/ missing manifest.json, skipping`)
        continue
      }

      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))

        if (!manifest.name) {
          this.log('error', `${entry.name}/manifest.json missing 'name' field`)
          continue
        }
        if (!manifest.handler) {
          this.log('error', `${entry.name}/manifest.json missing 'handler' field`)
          continue
        }

        // 门控单一来源（workflow/public-catalog.js）：graph 接口 + requires_state（router/registry 共用）
        const gate = gateReason(manifest, process.env)
        if (gate) {
          this.hidden.push({ name: manifest.name, reason: gate })
          this.log('info', `skipped (${gate}): ${manifest.name} (${entry.name})`)
          continue
        }

        const handlerPath = join(toolDir, manifest.handler)
        if (!existsSync(handlerPath)) {
          this.log('error', `${entry.name}/ handler not found: ${manifest.handler}`)
          continue
        }

        const handlerModule = await import(pathToFileURL(handlerPath).href)
        if (typeof handlerModule.handle !== 'function') {
          this.log('error', `${entry.name}/ handler.js must export 'handle' function`)
          continue
        }

        if (this.tools.has(manifest.name)) {
          this.log('warn', `duplicate tool name: ${manifest.name}, overwriting`)
        }

        this.tools.set(manifest.name, {
          manifest,
          handler: handlerModule.handle,
          dir: toolDir,
        })
        // R13: 记录 handler 磁盘 mtime——ESM 模块缓存不会热加载，callTool 时据此贴 note
        try { this._handlerMtimes.set(manifest.name, statSync(handlerPath).mtimeMs) } catch {}
        loaded++
        this.log('info', `loaded: ${manifest.name} (${entry.name})`)
      } catch (e) {
        this.log('error', `failed to load ${entry.name}: ${e.message}`)
      }
    }

    this.log('info', `registry loaded: ${loaded} tools from ${this.toolsDir}`)

    // r42：dependencies 声明式校验——声明的依赖工具必须已注册（与 S4 漏注册问题同源）
    this.dependencyIssues = []
    for (const [name, t] of this.tools) {
      for (const dep of t.manifest.dependencies || []) {
        if (typeof dep !== 'string' || !this.tools.has(dep)) {
          this.dependencyIssues.push({ tool: name, missing_dep: dep })
          this.log('warn', `tool ${name} declares dependency "${dep}" which is not registered`)
        }
      }
    }
    return loaded
  }

  listTools() {
    return Array.from(this.tools.values()).map(t => ({
      name: t.manifest.name,
      description: t.manifest.description,
      inputSchema: t.manifest.inputSchema,
    }))
  }

  hasTool(name) {
    return this.tools.has(name)
  }

  // LH-007：门控隐藏原因（mcp-server 对隐藏工具调用给出显式归因，而不是笼统 not found）
  getHiddenReason(name) {
    const h = this.hidden.find(x => x.name === name)
    return h ? h.reason : null
  }

  async callTool(name, args, context) {
    const tool = this.tools.get(name)
    if (!tool) {
      throw new Error(`Tool not found: ${name}`)
    }
    const t0 = Date.now()
    let status = 'ok'
    // A01：成功调用不写 error_code（null/省略）；只有真实失败才分类。
    let errorCode = null
    let result
    try {
      // LH-WO-005B: reject workspace/git/command effects before the handler can
      // create a backup, journal, task operation, or business-file write.
      const denied = readonlyViolationForTool(name, args || {})
      if (denied) {
        result = readonlyError(denied)
        status = 'error'
        errorCode = 'readonly_mode'
        return result
      }
      result = await tool.handler(args, context)
      normalizeErrorCode(result)
      // R13: ESM 模块缓存——handler 代码磁盘变化不会热加载；stat 检测到变化时贴 note（不自动重载，避免热加载事务风险）
      try {
        const hp = join(tool.dir, tool.manifest.handler)
        const curMtime = statSync(hp).mtimeMs
        if (this._handlerMtimes.get(name) !== curMtime) {
          if (result && typeof result === 'object' && !Array.isArray(result) && !result.error) {
            result = { ...result, note: 'handler code changed on disk (mtime) — restart MCP to load new version' }
          }
          // dogfood-050 P3：旧实现不更新 map → 每条响应都贴 note（噪声）；贴一次后收口（再次变更会再贴一次）
          this._handlerMtimes.set(name, curMtime)
        }
      } catch {}
      if (result?.error) { status = 'error'; errorCode = result.error_code || result.error || '' }
      // r8(F16)：write 系失败 shape 是 {success:false, error:{code}}——error 是对象，
      // 直接落 usage JSONL 的 error_code 字段会破坏遥测 schema（其余工具全是字符串）
      if (status === 'error' && (typeof errorCode !== 'string' || errorCode === '' || errorCode === '[object Object]')) {
        errorCode = (typeof result?.error === 'object' && result?.error?.code)
          ? result.error.code
          : (typeof result?.error === 'string' ? result.error : 'unknown')
      }
      if (status === 'ok') errorCode = null
      return result
    } catch (e) {
      status = 'crash'
      errorCode = e.message?.slice(0, 80) || 'unknown'
      throw e
    } finally {
      try {
        if (!this._usagePath) this._usagePath = getUsagePath()
        const entry = {
          ts: new Date().toISOString(),
          tool: name,
          success: status !== 'crash',
          status,
          error_code: errorCode,
          duration_ms: Date.now() - t0,
        }
        if (status === 'ok') {
          const metrics = extractMetrics(name, result)
          if (metrics) entry.metrics = metrics
        }
        appendFileSync(this._usagePath, JSON.stringify(entry) + '\n')
      } catch {}
    }
  }

  getToolNames() {
    return Array.from(this.tools.keys())
  }

  getToolCount() {
    return this.tools.size
  }
}

export default ToolRegistry
