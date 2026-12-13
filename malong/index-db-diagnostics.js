// index-db-diagnostics.js — 索引库故障诊断（2026-11-30 下游工单）
//
// 为什么单独一个模块：code-index.js 与包根的 index-doctor.mjs 必须共用同一套
// 「阶段 + 库路径 + SQLite 扩展码 + 伴生文件 + 目录可写性」描述，不能各写一份再漂移。
//
// 背景：Windows 的 SQLite VFS 把写/删除/加锁失败统一映射成 SQLITE_IOERR（文本恒为
// "disk I/O error"），没有扩展码和路径就无法定位；更严重的是 openHealthy 过去把任何非 BUSY
// 错误都当成「库损坏」rename 重建——一次瞬时 IO 错误会被放大成永久故障（重建时伴生 -wal
// 没搬干净，新旧库拼接 → 之后每次打开都 IOERR）。
import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getBackendName } from './db-adapter.js'

// better-sqlite3 的扩展码在 e.code（SQLITE_IOERR_DELETE 等）；Node fs 错误在 e.code（EACCES 等）
export function dbErrCode(e) {
  const code = String((e && e.code) || '').trim()
  if (code) return code
  return e && e.errno !== undefined ? 'errno=' + e.errno : 'n/a'
}

// 目录可写自检：把 SQLite 的 IOERR 还原成 Node 能说清楚的错误（EACCES/EPERM/ENOSPC/EROFS）
export function probeDirWritable(dir) {
  const base = join(dir, '.malong-write-probe-' + process.pid + '-' + Date.now())
  try {
    writeFileSync(base, 'ok')
    renameSync(base, base + '.r')
    unlinkSync(base + '.r')
    return { ok: true }
  } catch (e) {
    try { unlinkSync(base) } catch {}
    try { unlinkSync(base + '.r') } catch {}
    return { ok: false, error: dbErrCode(e) + ' ' + String((e && e.message) || e) }
  }
}

export function companionState(dbPath) {
  const parts = []
  for (const item of [['', 'db'], ['-wal', 'wal'], ['-shm', 'shm'], ['-journal', 'journal']]) {
    try { parts.push(item[1] + '=' + statSync(dbPath + item[0]).size + 'B') } catch {}
  }
  return parts.join(' ') || 'none'
}

// 一行式故障描述。extra.dir_probe 可复用已做过的探针（避免重复写盘探测）。
export function describeDbFailure(stage, dbPath, e, extra = {}) {
  const dirProbe = extra.dir_probe || probeDirWritable(dirname(dbPath))
  const fields = Object.assign({
    stage,
    db: dbPath,
    code: dbErrCode(e),
    message: String((e && e.message) || e),
    backend: getBackendName(),
    files: companionState(dbPath),
    dir_writable: dirProbe.ok ? 'yes' : 'no (' + dirProbe.error + ')',
  }, extra)
  delete fields.dir_probe
  return Object.keys(fields).map((k) => k + '=' + fields[k]).join('; ')
}

// 把 code-index.db + 伴生 -wal/-shm/-journal 一起搬到 corruptPath*（全有或全无）。
// 只搬主库会在原地留下旧 -wal：新库配旧 WAL 会把工作区永久卡在 IOERR（Windows 上 rename 被占用很常见）。
// -journal 是回滚日志（兼容档 journal=DELETE 下会有）：主库搬走而热日志留下，新库会被别人的回滚记录写花。
// 搬不动时回滚已搬的部分，保证调用方看到「什么都没动」。
export const DB_COMPANION_SUFFIXES = ['', '-wal', '-shm', '-journal']
export function moveDbCompanionsAside(dbPath, corruptPath) {
  const moved = []
  for (const suffix of DB_COMPANION_SUFFIXES) {
    if (!existsSync(dbPath + suffix)) continue
    try {
      renameSync(dbPath + suffix, corruptPath + suffix)
      moved.push(suffix)
    } catch (e) {
      for (const m of moved) { try { renameSync(corruptPath + m, dbPath + m) } catch {} }
      return { ok: false, error: e, suffix, moved: [] }
    }
  }
  return { ok: true, moved }
}

// 工作区缓存目录名的最后一段就是 hash（mcp-server.getWorkspaceDir 用 path.join 拼）。旧实现 split('/').pop()
// 在 Windows 上拿到的是整条路径：health cleanup / 启动 GC 的保护列表（protect.includes(e.name)）永不命中，
// 在用的索引库可以被删掉——r8(F11)/R16 的保护在 Windows 上一直是空的。
export function wsHashFromDir(dir) {
  const segs = String(dir || '').split(/[\\/]/).filter(Boolean)
  return segs.length ? segs[segs.length - 1] : null
}

// doctor 脚本在包根（DSH bundle 不带 scripts/）。错误回执里的建议必须是一条「照着敲就能跑」的命令：
// 绝对路径 + 调用方自己的 workspace_dir，模型不必知道 malong 装在哪、也不必切目录。
const DOCTOR_PATH = fileURLToPath(new URL('./index-doctor.mjs', import.meta.url))
export function doctorCommand(workspaceDir, extraFlags = '') {
  const ws = String(workspaceDir || '<workspace_dir>').replace(/"/g, '')
  const tail = extraFlags ? ' ' + extraFlags : ''
  return existsSync(DOCTOR_PATH)
    ? 'node "' + DOCTOR_PATH + '" --workspace "' + ws + '"' + tail
    : 'node index-doctor.mjs --workspace "' + ws + '"' + tail + '  (run it from the malong package directory)'
}

const _sameWorkspacePath = (a, b) => {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) !== '' && norm(a) === norm(b)
}

// 反查：这个工作区是否以「另一种写法」被索引过（Windows 盘符大小写、分隔符、尾斜杠）。
// 返回 { workspace_dir, hash } 或 null。只在算出来的索引目录不存在时才有意义。
export function findIndexedAs(workspaceDir, stateDir) {
  const root = join(stateDir, 'workspaces')
  let entries = []
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return null }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    try {
      const meta = JSON.parse(readFileSync(join(root, e.name, 'metadata.json'), 'utf-8'))
      if (meta && _sameWorkspacePath(meta.workspace_dir, workspaceDir)) {
        return { workspace_dir: meta.workspace_dir, hash: e.name }
      }
    } catch {}
  }
  return null
}

// 兼容档标记（2026-12-01 自查）：WAL 档失败后退到 compat 这件事必须「记住」。journal 模式是库文件的持久
// 属性，DELETE↔WAL 切换要独占锁——别的会话连着时切不动（SQLITE_BUSY）。不记的话第二个会话会重演
// 「试 WAL 失败 → 退兼容又被锁挡下」：WAL 真有问题的主机上，第二个会话永久打不开这个工作区。
export const PROFILE_MARKER_SUFFIX = '.sqlite-profile'
export function profileMarkerPath(dbPath) { return dbPath + PROFILE_MARKER_SUFFIX }
export function readSqliteProfileMarker(dbPath) {
  try { return readFileSync(profileMarkerPath(dbPath), 'utf-8').trim() === 'compat' ? 'compat' : null } catch { return null }
}
export function writeSqliteProfileMarker(dbPath, profile) {
  try { writeFileSync(profileMarkerPath(dbPath), profile + String.fromCharCode(10)) } catch {}
}
export function clearSqliteProfileMarker(dbPath) {
  try { unlinkSync(profileMarkerPath(dbPath)) } catch {}
}
