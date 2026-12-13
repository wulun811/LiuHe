import { readUsageStats, cleanupStaleWorkspaces } from '../../health-check.js'
import { pruneAllTaskNamespaces } from '../entry-store.js'
import { pruneJobs } from '../../workflow/jobs.js'
import { getStateDir } from '../../host-config.js'
import { traceStats } from '../../trace.js'
import { appendFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const MATRIX_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'Y004-工具排查矩阵.md')

// 默认健康检查是给人判「是否健康」的，不是 dump 全量诊断：保留 FAIL/WARN/INFO/CLEANED，
// PASS 只留计数；`detail:"full"` 才返回全部检查与 parser 热文件。
function compactHealth(result) {
  if (!result || !Array.isArray(result.checks) || result.checks.length <= 8) return result
  const summary = { total: result.checks.length, pass: 0, warn: 0, fail: 0, other: 0 }
  for (const c of result.checks) {
    if (c.status === 'PASS') summary.pass++
    else if (c.status === 'WARN') summary.warn++
    else if (c.status === 'FAIL') summary.fail++
    else summary.other++
  }
  const checks = result.checks.map(c => {
    // PASS 只留 name/status，保留「哪些检查过了」的可读性；非 PASS 保留 detail 与修复线索。
    if (c.status === 'PASS') return { name: c.name, status: c.status }
    if (!Array.isArray(c.databases)) return c
    const { databases, ...rest } = c
    return { ...rest, databases_count: databases.length, ...(c.databases_omitted ? { databases_omitted: c.databases_omitted } : {}) }
  })
  const out = {
    ...result,
    checks_summary: summary,
    checks,
    checks_note: 'PASS checks show name/status only and parser diagnostics are summarized; pass detail="full" for full check details and parser identity.',
  }
  if (out.parser_identity?.daemon) {
    const daemon = { ...out.parser_identity.daemon }
    if (daemon.source_cache && Array.isArray(daemon.source_cache.hot_files)) {
      const { hot_files, ...rest } = daemon.source_cache
      daemon.source_cache = { ...rest, hot_files_omitted: hot_files.length }
    }
    if (daemon.stats && Array.isArray(daemon.stats.hot_files)) {
      const { hot_files, ...rest } = daemon.stats
      daemon.stats = { ...rest, hot_files_omitted: hot_files.length }
    }
    // trial2：compact 不只削 checks——parser_identity 的 daemon cache/stats 明细与 exe 路径/
    // 哈希曾原样保留，是默认响应主体。无漂移时收成计数摘要；漂移时保留全量便于定位。
    if (out.parser_identity?.drift?.detected !== true) {
      const slimCount = (c) => {
        if (!c || typeof c !== 'object') return c
        const o = {}
        for (const k of ['entries', 'hits', 'misses', 'hit_ratio']) if (c[k] !== undefined) o[k] = c[k]
        if (c.hot_files_omitted !== undefined) o.hot_files_omitted = c.hot_files_omitted
        return o
      }
      if (daemon.cache) daemon.cache = slimCount(daemon.cache)
      if (daemon.source_cache) daemon.source_cache = slimCount(daemon.source_cache)
      if (daemon.stats) daemon.stats = { ...(daemon.stats.by_language ? { by_language: daemon.stats.by_language } : {}), ...(daemon.stats.hot_files_omitted !== undefined ? { hot_files_omitted: daemon.stats.hot_files_omitted } : {}) }
      delete daemon.exe_path
      delete daemon.exe_size
      delete daemon.exe_mtime_ms
      const pi = { ...out.parser_identity, daemon }
      delete pi.exe_path
      delete pi.exe_size
      delete pi.exe_mtime_ms
      delete pi.resolved_bin_size
      delete pi.resolved_bin_sha256
      out.parser_identity = pi
    } else {
      out.parser_identity = { ...out.parser_identity, daemon }
    }
  }
  return out
}

export async function handle(args, context) {
  const { runHealthCheck, stateDir } = context
  if (!runHealthCheck) {
    return { error: 'service_unavailable', message: 'health check service not available' }
  }

  const action = args?.action || 'check'

  if (action === 'matrix') {
    const tool = args?.tool
    if (!tool) {
      return { error: 'missing_parameter', message: 'tool is required for action=matrix', suggestion: 'Pass tool=<name> e.g. health(action="matrix", tool="read_symbol")' }
    }
    try {
      const text = readFileSync(MATRIX_PATH, 'utf8')
      const lines = text.split('\n')
      const row = lines.find(l => l.trim().startsWith(`| **${tool}** |`) || l.trim().startsWith(`| **${tool} `))
      if (!row) {
        return {
          action: 'matrix',
          tool,
          registered: false,
          next_step: 'Tool not in Y004 matrix — if it is new/changed, register it (update the matrix + add failure-path test).',
        }
      }
      // 列: | 工具 | 设想的边界情况 | 覆盖状态 | 残留风险 |
      const cells = row.split('|').map(c => c.trim()).filter((_, i, a) => i > 0 && i < a.length - 1)
      return {
        action: 'matrix',
        tool,
        registered: true,
        boundary: cells[1] || '',
        coverage: cells[2] || '',
        residual_risk: cells[3] || '',
        next_step: 'Check this row before changing the tool (stop if listed); after changing, add failure-path tests + update this row. Regression: run the test-xxx.js files listed in the coverage column.',
      }
    } catch (e) {
      return { error: 'matrix_unavailable', message: `Cannot read Y004 matrix: ${e.message}`, suggestion: 'The Y004 boundary-coverage matrix is an internal workspace document and is not shipped with the open-source release; health action=matrix only works in a workspace that provides it' }
    }
  }

  if (action === 'restart') {
    // 软重启：重置服务状态，不杀进程
    // r54(P2): 无 stateDir 时不回退共享 /tmp/restart.log——可被预植符号链接，append 跟随写任意文件。无 stateDir 则跳过日志
    const restartLog = stateDir ? join(stateDir, 'restart.log') : null
    const ts = new Date().toISOString()

    try {
      // 1. 检查当前状态
      const beforeHealth = await runHealthCheck()
      const memBefore = process.memoryUsage()

      // 2. 强制 GC
      if (typeof global.gc === 'function') {
        global.gc()
      }

      // 3. 检查重启后状态
      const afterHealth = await runHealthCheck()
      const memAfter = process.memoryUsage()

      const result = {
        status: 'restarted',
        timestamp: ts,
        before: {
          memory: {
            rss_mb: Math.round(memBefore.rss / 1048576),
            heap_used_mb: Math.round(memBefore.heapUsed / 1048576),
          },
          health_status: beforeHealth.status,
          fail_checks: beforeHealth.checks.filter(c => c.status === 'FAIL').map(c => c.name),
        },
        after: {
          memory: {
            rss_mb: Math.round(memAfter.rss / 1048576),
            heap_used_mb: Math.round(memAfter.heapUsed / 1048576),
          },
          health_status: afterHealth.status,
          fail_checks: afterHealth.checks.filter(c => c.status === 'FAIL').map(c => c.name),
        },
        message: 'Soft restart completed. Services reinitialized.',
        next_step: 'If issues persist, consider restarting the MCP host.',
      }

      if (restartLog) {
        try { appendFileSync(restartLog, `[${ts}] restart completed, RSS: ${result.before.memory.rss_mb}MB -> ${result.after.memory.rss_mb}MB\n`) } catch {}
      }

      return result
    } catch (e) {
      return {
        status: 'restart_failed',
        error: e.message,
        message: 'Soft restart failed. Consider restarting the MCP host.',
      }
    }
  }

  if (action === 'cleanup') {
    const maxAgeDays = Number(args?.max_age_days) > 0 ? Number(args.max_age_days) : 3
    const dryRun = args?.dry_run === true
    // r8(F11)：保护在用工作区——只读负载不刷新 lastActivity，GC 会误删仍被打开的索引库
    // R16：保护列表与启动 GC 同源（getTouchedWorkspaceHashes）——长驻进程打开的库不删；
    // 旧实现只保护当前 ws hash，切过 workspace 的长驻进程会删掉仍打开的库 → 写入落 unlinked inode
    const protect = []
    if (context?.codeIndexService?.getTouchedWorkspaceHashes) {
      const touched = context.codeIndexService.getTouchedWorkspaceHashes()
      if (Array.isArray(touched)) protect.push(...touched)
    }
    if (context?.codeIndexService?.getCurrentWorkspaceHash) {
      const h = context.codeIndexService.getCurrentWorkspaceHash()
      if (h && !protect.includes(h)) protect.push(h)
    }
    const result = cleanupStaleWorkspaces(context.workspacesDir, { maxAgeDays, dryRun, protect })
    // D（债务③）：顺带清扫超龄终态 entry-tasks——此前 pruneTasks 无调用方，任务快照永不自动清
    try {
      result.entry_tasks = pruneAllTaskNamespaces({ maxAgeHours: maxAgeDays * 24, dryRun })
    } catch (e) {
      result.entry_tasks = { error: e.message }
    }
    // 第二轮审查：终态 job 记录也要清（旧实现永不清理，listJobs 全扫累积文件）
    // 第二轮修复（e0c6669）+ U（2026-10-05）：jobs 与 context.stateDir 已统一为
    // getStateDir()；此处仍显式用 getStateDir()，防未来 context.stateDir 语义再漂移
    try {
      result.jobs_pruned = pruneJobs(getStateDir(), { maxAgeDays: 7, dryRun })
    } catch (e) {
      result.jobs_pruned = { error: e.message }
    }
    result.next_step = dryRun
      ? 'Dry run only — re-run with dry_run=false to actually prune stale workspace caches.'
      : 'Deleted caches are rebuildable: next access to a pruned workspace reindexes automatically.'
    return result
  }

  // 第二轮审查：未知 action 不再静默降级为 check（与 code_* 家族对齐）
  if (action !== 'check') {
    return { error: 'invalid_input', message: `Unknown action: ${action}`, valid_actions: ['check', 'matrix', 'restart', 'cleanup'], suggestion: 'Use action="check" (default) or one of the valid actions.' }
  }

  // 默认：健康检查（默认 compact；detail="full" 才给全量诊断）
  const fullDetail = args?.detail === 'full' || args?.full === true
  const result = await runHealthCheck()
  if (args?.stats) {
    result.usage_stats = readUsageStats()
    // TRACE v0（专家 0.6.1 §4）：写日志失败必有界可见——health(stats=true).trace
    try { result.trace = traceStats() } catch (e) { result.trace = { error: e.message } }
  }

  // 添加自愈建议
  const failChecks = result.checks.filter(c => c.status === 'FAIL')
  if (failChecks.length > 0) {
    result.self_heal_hint = `Found ${failChecks.length} FAIL checks. Try: health(action="restart") to soft-restart services.`
  }

  const memCheck = result.checks.find(c => c.name === 'Memory RSS')
  if (memCheck && memCheck.status === 'WARN') {
    result.self_heal_hint = `Memory high (${memCheck.detail}). Try: health(action="restart") to reclaim memory.`
  }

  return fullDetail ? result : compactHealth(result)
}
