#!/usr/bin/env node
// index-doctor.mjs — 索引库体检（2026-11-30 下游工单：reindex / code_task 恒定 "disk I/O error"）
//
// 用法（在 malong 包根目录执行）：
//   node index-doctor.mjs --workspace <项目目录>
//   node index-doctor.mjs --workspace <项目目录> --repair   # 把库(+wal/shm/journal)整体搬开，下次 reindex 重建
//   node index-doctor.mjs --workspace <项目目录> --reset-profile  # 清掉兼容档标记，下次重新尝试 WAL
//   node index-doctor.mjs --workspace <项目目录> --json
//
// 输出：环境 → 路径 → 文件状态 → 目录可写探针 → 分阶段 SQLite 操作（带扩展码）→ 结论与建议。
// 只读：除 --repair 外不写业务库；目录可写探针会在索引目录建一个临时文件并立即删除。
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const imp = (p) => import(pathToFileURL(p).href)
const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }
const JSON_OUT = has('--json')
const REPAIR = has('--repair')
const RESET_PROFILE = has('--reset-profile')
const workspace = resolve(val('--workspace', process.cwd()))

const { getStateDir, readPackageVersion } = await imp(join(__dirname, 'host-config.js'))
const { createDb, getBackendInfo } = await imp(join(__dirname, 'db-adapter.js'))
const { clearSqliteProfileMarker, findIndexedAs, moveDbCompanionsAside, probeDirWritable, profileMarkerPath, readSqliteProfileMarker } = await imp(join(__dirname, 'index-db-diagnostics.js'))

const stateDir = getStateDir()
const hash = createHash('md5').update(workspace).digest('hex').slice(0, 12)
const wsDir = join(stateDir, 'workspaces', hash)
const dbPath = join(wsDir, 'code-index.db')

// 显式点名原生后端却不可用时 getBackendInfo() 会抛——体检脚本不能跟着崩：把原因记下来继续往下查
let backend = null
try { backend = getBackendInfo() } catch (e) { backend = { error: String((e && e.message) || e) } }

const out = {
  workspace,
  version: readPackageVersion(__dirname),
  state_dir: stateDir,
  index_dir: wsDir,
  db_path: dbPath,
  env: {
    node: process.version,
    platform: process.platform + ' ' + process.arch,
    MALONG_STATE_DIR: process.env.MALONG_STATE_DIR || null,
    MALONG_INDEX_BACKEND: process.env.MALONG_INDEX_BACKEND || null,
    MALONG_INDEX_SQLITE_PROFILE: process.env.MALONG_INDEX_SQLITE_PROFILE || null,
    HOME: process.env.HOME || null,
    USERPROFILE: process.env.USERPROFILE || null,
    TMPDIR: process.env.TMPDIR || null,
    TMP: process.env.TMP || null,
    TEMP: process.env.TEMP || null,
  },
  backend,
  files: {},
  dir: null,
  stages: [],
  repair: null,
  verdict: { ok: false, first_failure: null, suggestions: [] },
}

if (backend && backend.error) out.stages.push({ stage: 'backend', ok: false, code: 'BACKEND_UNAVAILABLE', message: backend.error })

const stage = (name, fn) => {
  try {
    const detail = fn()
    out.stages.push({ stage: name, ok: true, detail: detail === undefined ? null : detail })
    return { ok: true, detail }
  } catch (e) {
    out.stages.push({
      stage: name,
      ok: false,
      code: String((e && e.code) || (e && e.errno) || 'n/a'),
      message: String((e && e.message) || e),
    })
    return { ok: false, error: e }
  }
}

// ── 1. 文件状态 ──
for (const item of [['db', ''], ['wal', '-wal'], ['shm', '-shm'], ['journal', '-journal']]) {
  const p = dbPath + item[1]
  try {
    const st = statSync(p)
    out.files[item[0]] = { path: p, exists: true, size: st.size, mtime: st.mtime.toISOString() }
  } catch {
    out.files[item[0]] = { path: p, exists: false }
  }
}
out.files.corrupt_copies = existsSync(wsDir)
  ? readdirSync(wsDir).filter((f) => f.indexOf('code-index.db.corrupt-') === 0)
  : []
// 兼容档标记：出现过就说明 WAL 档在这台机器上失败过，之后的会话都按 journal=DELETE / mmap=0 打开
out.profile_marker = readSqliteProfileMarker(dbPath)

// ── 2. 目录可写 ──
// 索引目录不存在 ≠ 故障：工作区还没被索引过。但 stateDir 本身存在却不可写是真故障（MCP 启动时建不了 workspaces/）
const hasIndexDir = existsSync(wsDir)
if (hasIndexDir) {
  out.dir = probeDirWritable(wsDir)
  if (!out.dir.ok) out.stages.push({ stage: 'dir-writable', ok: false, code: out.dir.error.split(' ')[0], message: out.dir.error })
  else out.stages.push({ stage: 'dir-writable', ok: true, detail: 'create+rename+delete ok' })
} else {
  out.stages.push({ stage: 'dir-writable', ok: true, detail: 'index dir does not exist yet (workspace not indexed): ' + wsDir })
  if (existsSync(stateDir)) {
    out.state_dir_probe = probeDirWritable(stateDir)
    if (!out.state_dir_probe.ok) {
      out.stages.push({ stage: 'state-dir-writable', ok: false, code: out.state_dir_probe.error.split(' ')[0], message: 'state dir not writable: ' + out.state_dir_probe.error })
    }
  }
  // 路径写法不一致（Windows 盘符大小写 / 分隔符 / 尾斜杠）会算出另一个 hash：按 metadata.json 反查给线索
  out.indexed_as = findIndexedAs(workspace, stateDir)
}

// ── 3. 分阶段 SQLite 操作 ──
let db = null
if (existsSync(dbPath)) {
  try {
    db = await createDb(dbPath, { timeout: 2000, preserveJournalMode: true })
    out.stages.push({ stage: 'open', ok: true, detail: 'opened' })
  } catch (e) {
    out.stages.push({ stage: 'open', ok: false, code: String((e && e.code) || 'n/a'), message: String((e && e.message) || e) })
  }
  if (db) {
    const jm = stage('journal_mode', () => String(db.pragma('journal_mode', { simple: true })))
    // 被别的连接独占时，后续每个 SQLite 操作都要各等一次 busy_timeout（4 段 × 2×timeout ≈ 40s）——
    // 第一个 SQLITE_BUSY 已经足够定性，剩下的跳过并明说。
    const busy = jm && !jm.ok && /SQLITE_BUSY/.test(String(jm.code || ''))
    if (busy) {
      out.stages.push({ stage: 'locked', ok: false, code: 'SQLITE_BUSY', message: 'DB is locked by another connection; integrity/write checks skipped' })
    } else {
      stage('integrity_check', () => {
        const r = db.pragma('integrity_check')
        const ok = Array.isArray(r) && r.length === 1 && r[0] && r[0].integrity_check === 'ok'
        if (!ok) { const e = new Error('integrity_check: ' + JSON.stringify(r).slice(0, 200)); e.code = 'INTEGRITY'; throw e }
        return 'ok'
      })
      stage('write-probe', () => {
        db.exec('BEGIN IMMEDIATE')
        try {
          db.exec('CREATE TABLE IF NOT EXISTS __malong_doctor_probe (x INTEGER)')
          db.prepare('INSERT INTO __malong_doctor_probe (x) VALUES (?)').run(1)
        } finally {
          try { db.exec('ROLLBACK') } catch {}
        }
        return 'write+rollback ok'
      })
    }
    try { db.close() } catch {}
  }
} else {
  out.stages.push({ stage: 'open', ok: true, detail: 'no index DB yet (workspace not indexed)' })
}

// ── 4. --repair ──
if (REPAIR) {
  if (!existsSync(dbPath)) {
    out.repair = { attempted: true, ok: false, message: 'nothing to repair (no code-index.db)' }
  } else {
    const target = dbPath + '.corrupt-' + Date.now()
    const mv = moveDbCompanionsAside(dbPath, target)
    out.repair = mv.ok
      ? { attempted: true, ok: true, moved_to: target, moved: mv.moved, next: 'call reindex(workspace_dir=...); the DB will be rebuilt' }
      : { attempted: true, ok: false, blocked: dbPath + mv.suffix, code: String((mv.error && mv.error.code) || 'n/a'), message: String((mv.error && mv.error.message) || mv.error) }
    // 新库从零开始：兼容档标记随旧库作废
    if (mv.ok) { clearSqliteProfileMarker(dbPath); out.profile_marker = null }
  }
}

// ── 4b. --reset-profile：修好主机/卷之后重新尝试 WAL ──
if (RESET_PROFILE) {
  const had = readSqliteProfileMarker(dbPath)
  clearSqliteProfileMarker(dbPath)
  out.profile_marker = null
  out.profile_reset = { attempted: true, had, next: 'close other malong sessions on this workspace, then call reindex(workspace_dir=...): the next init will try WAL again' }
}

// ── 5. 结论 ──
const failed = out.stages.filter((s) => !s.ok)
out.verdict.ok = failed.length === 0 && (!out.dir || out.dir.ok)
out.verdict.repaired = !!(out.repair && out.repair.ok)
out.verdict.first_failure = failed.length ? failed[0] : null
const S = out.verdict.suggestions
if (out.profile_marker) {
  S.push('This workspace fell back to the compat SQLite profile earlier (marker: ' + profileMarkerPath(dbPath) + '). Sessions open it with journal=DELETE / mmap=0 / temp=MEMORY. After the host/volume/AV cause is fixed, close other malong sessions on this workspace and run --reset-profile to try WAL again.')
}
if (out.indexed_as && out.indexed_as.workspace_dir !== workspace) {
  S.push('This workspace was indexed under a different spelling of the path: ' + out.indexed_as.workspace_dir + ' (index dir ' + out.indexed_as.hash + '). Path lookup is case- and separator-sensitive: pass exactly the path the malong session was given.')
}
if (!out.verdict.ok) {
  const first = failed[0] || {}
  const code = String(first.code || '')
  const msg = String(first.message || '')
  const corruption = /SQLITE_(CORRUPT|NOTADB|FORMAT)/.test(code) || code === 'INTEGRITY'
  if (first.stage === 'dir-writable' || /EACCES|EPERM|ENOSPC|EROFS/.test(code + ' ' + msg)) {
    S.push('The index directory is not writable by this process. Fix the ACL/permissions for: ' + wsDir)
    S.push('On Windows also check: antivirus/EDR controlled-folder protection, read-only attribute, and whether another user (elevated vs not) created the dir.')
  }
  if (/SQLITE_BUSY|database is locked/.test(code + ' ' + msg)) {
    S.push('Another malong session (or another process) is using this index DB right now. Close other sessions on this workspace and rerun; a transient lock clears by itself.')
  }
  if (first.stage === 'state-dir-writable') {
    S.push('The malong state dir itself is not writable: ' + stateDir + ' — fix permissions there, or point MALONG_STATE_DIR at a known-writable local disk.')
  }
  if (first.stage === 'backend') {
    S.push('MALONG_INDEX_BACKEND requests a backend that cannot load here (' + msg + '). Unset it (auto) or set MALONG_INDEX_BACKEND=sqljs.')
  }
  if (corruption) {
    S.push('The index DB is corrupt or not a SQLite database. Back it up and rebuild: node index-doctor.mjs --workspace <dir> --repair (all-or-nothing move of db+wal+shm+journal), then call reindex(workspace_dir=...).')
  } else if (/SQLITE_IOERR|SQLITE_CANTOPEN|SQLITE_PERM|disk I\/O|unable to open/.test(code + ' ' + msg)) {
    S.push('Native SQLite cannot do file I/O here. As an immediate workaround set MALONG_INDEX_BACKEND=sqljs (WASM backend; uses plain fs read/write).')
    S.push('If it is WAL/mmap-specific (works with the WASM backend), try MALONG_INDEX_SQLITE_PROFILE=compat (journal=DELETE, mmap=0, temp in memory).')
    if (out.dir && out.dir.ok) {
      S.push('Directory writes work but SQLite fails: most likely a lock/sharing issue on code-index.db/-wal (another malong session, antivirus, backup/sync agent). Close other malong sessions and retry.')
    }
  }
  if (out.files.corrupt_copies && out.files.corrupt_copies.length) {
    S.push('Found ' + out.files.corrupt_copies.length + ' .corrupt-* copy(ies): the DB was rebuilt before. If failures repeat, keep one copy and report it.')
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify(out, null, 2))
} else {
  const line = (k, v) => console.log('  ' + k.padEnd(22) + v)
  console.log('malong index-doctor  (malong ' + out.version + ')')
  console.log('\n[环境]')
  line('node / platform', out.env.node + ' / ' + out.env.platform)
  line('state dir', out.state_dir)
  line('index dir', out.index_dir)
  line('db path', out.db_path)
  line('backend', out.backend.backend ? out.backend.backend + (out.backend.forced ? ' (forced=' + out.backend.forced + ')' : '') + (out.backend.sqlite_version ? ' sqlite=' + out.backend.sqlite_version : '') : 'unavailable: ' + out.backend.error)
  line('env', 'MALONG_STATE_DIR=' + String(out.env.MALONG_STATE_DIR) + ' MALONG_INDEX_BACKEND=' + String(out.env.MALONG_INDEX_BACKEND) + ' MALONG_INDEX_SQLITE_PROFILE=' + String(out.env.MALONG_INDEX_SQLITE_PROFILE))
  line('TMP/TEMP/TMPDIR', [out.env.TMPDIR, out.env.TMP, out.env.TEMP].map((x) => String(x)).join(' / '))
  console.log('\n[文件]')
  for (const k of ['db', 'wal', 'shm', 'journal']) {
    const f = out.files[k]
    line(k, f.exists ? f.size + 'B  ' + f.path : '(missing) ')
  }
  line('sqlite profile', out.profile_marker ? 'compat (WAL was given up earlier; marker ' + profileMarkerPath(dbPath) + ' — reset with --reset-profile)' : 'wal (no compat marker)')
  if (out.files.corrupt_copies.length) line('.corrupt-*', out.files.corrupt_copies.join(', '))
  console.log('\n[分阶段检查]')
  for (const s of out.stages) {
    line(s.stage, s.ok ? 'OK' + (s.detail ? '  (' + s.detail + ')' : '') : 'FAIL  code=' + s.code + '  ' + s.message)
  }
  if (out.repair) {
    console.log('\n[修复]')
    line('--repair', out.repair.ok ? 'moved to ' + out.repair.moved_to : 'failed: ' + (out.repair.blocked || '') + ' ' + (out.repair.message || ''))
  }
  if (out.profile_reset) {
    console.log('\n[兼容档标记]')
    line('--reset-profile', 'cleared (had: ' + (out.profile_reset.had || 'none') + '); next reindex will try WAL again')
  }
  console.log('\n[结论]')
  line('verdict', out.verdict.ok ? 'OK' : 'PROBLEM')
  if (out.verdict.repaired) line('repaired', 'yes (DB moved aside; run reindex to rebuild)')
  if (!out.verdict.ok && out.verdict.first_failure) {
    line('first failure', out.verdict.first_failure.stage + '  code=' + out.verdict.first_failure.code + '  ' + out.verdict.first_failure.message)
  }
  for (const s of S) console.log('  - ' + s)
  if (out.verdict.ok && !existsSync(dbPath)) {
    console.log('  - No index DB for this workspace yet — nothing is wrong; call reindex(workspace_dir=...) to build it.' + (out.indexed_as ? ' (see the path-spelling note above)' : ''))
  } else if (out.verdict.ok) {
    console.log('  - Index DB is readable and writable from this process. If tools still fail, capture the exact error text (it now includes stage/db/extended code).')
  }
  console.log('')
}

process.exit(out.verdict.ok || out.verdict.repaired ? 0 : 1)
