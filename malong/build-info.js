// build-info.js — 实际加载产物的构建身份（A01/Q2，2026-12-02 专家裁决）
//
// 约束：
//  · build_commit 必须来自实际加载产物（build-info.json），不是宿主自报的 env，
//    也不是每次调用动态执行 git / 读当前 .git/HEAD。
//  · 构建时由 scripts/stamp-build.mjs 写入；产物缺失时返回 unknown，不猜。
//  · process_instance / host_session 与 session 分开：
//      session           —— 兼容旧轨迹的本地关联 ID（env 或 pid+启动时刻派生）
//      process_instance  —— 进程身份（pi-*），不用于授权
//      host_session      —— 仅当可信宿主明确注入 MALONG_HOST_SESSION 时记录（短哈希）
//  · PID + 启动时刻的跨机器/PID 重用/时钟变化不构成授权依据；这里只做本地匿名关联。
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const UNKNOWN = 'unknown'

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf-8')) } catch { return null }
}

function safeString(v, max = 128) {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null
}

// 进程启动时刻：同一进程内跨模块重载稳定（测试动态 import / 缓存 query / 热更新）。
export function getProcessStartMs() {
  const cached = globalThis.__MALONG_PROCESS_START_MS
  if (Number.isFinite(cached)) return cached
  const t = Math.round((Date.now() - process.uptime() * 1000) / 1000) * 1000
  globalThis.__MALONG_PROCESS_START_MS = t
  return t
}

export function processInstanceId({ pid = process.pid, startMs = getProcessStartMs() } = {}) {
  const p = Number.isFinite(Number(pid)) ? String(Number(pid)) : String(process.pid)
  const t = Number.isFinite(Number(startMs)) ? String(Math.trunc(Number(startMs))) : String(getProcessStartMs())
  return 'pi-' + createHash('sha256').update(p + '|' + t).digest('hex').slice(0, 12)
}

// 可信宿主会话：只认显式 MALONG_HOST_SESSION（由宿主集成注入）。通用 SESSION_ID /
// OPENCODE_SESSION 仍只作为旧 session 通道，不自动升级成 host_session。
export function hostSessionId(env = process.env) {
  const raw = safeString(env.MALONG_HOST_SESSION, 512)
  if (!raw) return null
  return 'hs-' + createHash('sha256').update(raw).digest('hex').slice(0, 12)
}

function safeComponent(c) {
  if (!c || typeof c !== 'object') return null
  const out = {}
  for (const k of ['version', 'artifact_hash', 'build_id', 'sha256', 'file', 'binary', 'path', 'source']) {
    const s = safeString(c[k], 512)
    if (s) out[k] = s
  }
  for (const k of ['file_count', 'size']) {
    if (Number.isFinite(c[k])) out[k] = c[k]
  }
  return Object.keys(out).length ? out : null
}

export function readBuildInfo(baseDir = __dirname) {
  const pkg = readJson(join(baseDir, 'package.json'))
    || readJson(join(baseDir, '..', 'package.json'))
    || {}
  const raw = readJson(join(baseDir, 'build-info.json'))
  const version = safeString(raw?.version) || safeString(pkg.version) || UNKNOWN
  const commit = safeString(raw?.commit, 64) || UNKNOWN
  const artifactHash = safeString(raw?.artifact_hash, 64) || UNKNOWN
  const buildId = safeString(raw?.build_id, 128)
    || (commit !== UNKNOWN ? `malong-${version}-${commit.slice(0, 12)}` : UNKNOWN)
  const components = raw?.components && typeof raw.components === 'object'
    ? {
        server: safeComponent(raw.components.server),
        bridge: safeComponent(raw.components.bridge),
        parser: safeComponent(raw.components.parser),
      }
    : null
  return {
    product: 'malong',
    version,
    package_version: version,
    commit,
    build_commit: commit,
    dirty: typeof raw?.dirty === 'boolean' ? raw.dirty : UNKNOWN,
    build_id: buildId,
    artifact_hash: artifactHash,
    built_at: safeString(raw?.built_at, 64),
    source: safeString(raw?.source, 32) || (raw ? 'artifact' : 'unknown'),
    build_info_source: raw ? 'artifact' : 'missing',
    ...(components ? { components } : {}),
  }
}

export function getBuildIdentity(extra = {}) {
  return {
    ...readBuildInfo(),
    pid: extra.pid || process.pid,
    node: extra.node || process.version,
  }
}
