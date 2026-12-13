// entry-store.js — S2 任务状态持久化（ADR-001）。
// 位置：$MALONG_STATE_DIR/entry-tasks/<wsHash>/（不污染用户仓库）。
// 模型：事件先行（jsonl 权威）→ 原子写快照（物化缓存）；revision/CAS；request_id 去重。
// 崩溃窗口 W1（快照旧/事件新 → 重建）、W2（原子写无半截）、W3（jsonl 尾部半行丢弃）、W4（仅索引无快照 → 忽略）。
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync, mkdtempSync,
  openSync, writeSync, fsyncSync, closeSync, statSync, readSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { atomicWrite } from '../path-guard.js'
import { getStateDir } from '../host-config.js'

const TASK_ROOT = 'entry-tasks'

// D-02（2026-10-29 专家裁决 A）：任务终态的唯一判据。
// 旧实现有三套不一致的定义：写守卫只拦 cancelled、pruneTasks 认 4 个、
// unknownTaskError 排除 1 个 —— 同一个事实在不同消费者眼里不同，
// 结果是「写守卫放行 → 写进一个即将被清理的任务」。
// 定义放底层 store，由 entry-shared / prune / 候选列表共同复用（避免循环依赖）。
const TERMINAL_LIFECYCLES = new Set(['cancelled', 'completed', 'done', 'abandoned'])

export function isTerminalLifecycle(lifecycle) {
  return typeof lifecycle === 'string' && TERMINAL_LIFECYCLES.has(lifecycle)
}

// Q4/D7（2026-12-02 专家裁决）：active 必须有明确判据。
// 旧实现把「不是终态」一律算 active，于是一个损坏/未知 lifecycle 的任务
// 会同时出现在 active 计数里、又不被写守卫拦住——统计和门禁对同一事实说法不同。
// 这里只认显式 active；未知/缺失由调用方单列 unknown，不冒充 active，也不冒充终态。
export const ACTIVE_LIFECYCLE = 'active'

export function isActiveLifecycle(lifecycle) {
  return lifecycle === ACTIVE_LIFECYCLE
}

// LH-CA-01 v1.2 F7：终态任务的 TTL 清理不能删掉仍有恢复义务的资产。
// incomplete close 保留了未满足的验证义务；cancel 把不确定写入收口为 abandoned，
// 这两类记录是后续核对/恢复的唯一线索。正常关闭且 unresolved 为空的任务仍按原 TTL 清理。
export function hasRecoveryObligation(task) {
  if (!task || typeof task !== 'object') return false
  // 历史 completed 没有 closure 记录：无法证明是正常完成，也不能证明没有恢复义务。
  // 保守保留，直到人明确处理；不把「旧字段缺失」猜成正常完成。
  if (task.lifecycle === 'completed' && !task.completion?.closure_outcome) return true
  // 旧版 lifecycle=completed 事件没有 closure_outcome，重放会补 legacy_unknown 标记。
  if (task.completion?.legacy_unknown === true) return true
  if (task.completion?.closure_outcome === 'incomplete') return true
  if (task.closure_outcome === 'incomplete') return true
  if (Array.isArray(task.completion?.unresolved) && task.completion.unresolved.length > 0) return true
  return (task.operations || []).some(o => o && ['indeterminate', 'abandoned'].includes(o.state))
}

// E2 stateless 臂：MALONG_ENTRY_EPHEMERAL=1 → 每进程一个临时根，进程重启即丢（同进程内仍持久）。
// 与 stateful 臂共用同一套 store 逻辑（不改写路径），仅后端根不同——保证能力匹配、只差“跨重启存活”。
let EPHEMERAL_ROOT = null

function baseDir(workspaceDir) {
  if (process.env.MALONG_ENTRY_EPHEMERAL === '1') {
    if (!EPHEMERAL_ROOT) {
      EPHEMERAL_ROOT = mkdtempSync(join(tmpdir(), 'malong-eph-'))
      // 进程退出时清理临时根（best-effort；泄漏仅是 /tmp 残留，不影响正确性）
      process.once('exit', () => { try { rmSync(EPHEMERAL_ROOT, { recursive: true, force: true }) } catch {} })
    }
    return join(EPHEMERAL_ROOT, TASK_ROOT, wsHash(workspaceDir))
  }
  return join(getStateDir(), TASK_ROOT, wsHash(workspaceDir))
}

export function wsHash(workspaceDir) {
  // resolve 对齐 mcp-server.getWorkspaceDir（相对/绝对路径必须映射到同一命名空间）
  return createHash('md5').update(resolve(workspaceDir)).digest('hex').slice(0, 12) // malong-ignore: 仅用于缓存目录名
}
function ensureBase(workspaceDir) { const d = baseDir(workspaceDir); if (!existsSync(d)) mkdirSync(d, { recursive: true }); return d }
function taskPath(workspaceDir, taskId) { return join(baseDir(workspaceDir), `${taskId}.json`) }
function eventsPath(workspaceDir, taskId) { return join(baseDir(workspaceDir), `${taskId}.events.jsonl`) }
function reqIndexPath(workspaceDir) { return join(baseDir(workspaceDir), 'by-request.json') }

function endsWithNewline(p) {
  try {
    const st = statSync(p)
    if (st.size === 0) return true
    const fd = openSync(p, 'r')
    try { const b = Buffer.alloc(1); readSync(fd, b, 0, 1, st.size - 1); return b[0] === 0x0a } finally { closeSync(fd) }
  } catch { return true }
}

function appendEventFile(workspaceDir, taskId, event) {
  // LH-CA-01 v1.2 F1：仅测试用事件写失败注入（EIO），验证“事件未落盘 → 不得报完成”。
  if (process.env.MALONG_TEST_TASK_EVENT_FAIL === '1'
    && event?.type === 'lifecycle' && event?.lifecycle === 'completed') {
    const e = new Error('injected task event append failure')
    e.code = 'EIO'
    throw e
  }
  ensureBase(workspaceDir)
  const p = eventsPath(workspaceDir, taskId)
  // W3 修复：上一条若为撕裂半行（无换行），先补换行，避免后续事件被半行吞掉
  const prefix = existsSync(p) && !endsWithNewline(p) ? '\n' : ''
  const fd = openSync(p, 'a')
  try {
    writeSync(fd, prefix + JSON.stringify(event) + '\n')
    try { fsyncSync(fd) } catch {}
  } finally { closeSync(fd) }
  // LH-CA-01 v1.2 F4：仅测试用崩溃屏障——权威事件已 fsync、快照/响应尚未发生。
  // 与既有 MALONG_TEST_KILL_AFTER_WRITE 同型；生产环境不设置该 env，不改变正常路径。
  if (process.env.MALONG_TEST_KILL_AFTER_TASK_EVENT === '1'
    && event?.type === 'lifecycle' && event?.lifecycle === 'completed') {
    process.kill(process.pid, 'SIGKILL')
  }
}

// W3 语义（第二轮审查复核）：append 崩溃的残行会被后续 appendEventFile 的补 '\n' 修复，
// 残行不可解析但**后续行是崩溃后合法追加**（test-s2-store 固化：半行后事件必须仍可读）——
// 因此跳过不可解析行、不毒化后续是正确行为；旧注释「中间损坏则停止」与实现不符，已修正。
function readEventLines(p) {
  if (!existsSync(p)) return []
  const out = []
  for (const line of readFileSync(p, 'utf-8').split('\n')) {
    if (!line) continue
    try { out.push(JSON.parse(line)) } catch { continue } // W3：跳过不可解析行（残行），不毒化后续合法事件
  }
  return out
}

export function readEvents(workspaceDir, taskId) {
  return readEventLines(eventsPath(workspaceDir, taskId))
}

// 事件回放重建快照（事件为权威）。
function replayTaskEvents(events) {
  let t = null
  for (const ev of events) {
    if (ev.type === 'task_created') {
      t = {
        ...ev.task,
        materials: Array.isArray(ev.task?.materials) ? ev.task.materials.slice() : [],
        operations: Array.isArray(ev.task?.operations) ? ev.task.operations.slice() : [],
        evidence: Array.isArray(ev.task?.evidence) ? ev.task.evidence.slice() : [],
      }
    } else if (!t) {
      continue
    } else if (ev.type === 'material_added') {
      t.materials.push(ev.material)
      if (ev.revision != null) t.revision = ev.revision
      if (ev.node) t.node = ev.node
    } else if (ev.type === 'operation') {
      // S2.1：操作事件重放——按 operation_id 覆盖/追加（崩溃后状态可核对）
      t.operations = upsertById(t.operations, ev.operation, 'operation_id')
      // B03/B04 恢复资产：write_bases 随操作事件落盘，快照丢失后仍可恢复。
      if (Array.isArray(ev.write_bases)) {
        t.write_bases = ev.write_bases
        // seq 必须从恢复的 wbase_N 续号，否则快照丢失后会生成重复 read_ref。
        for (const b of ev.write_bases) {
          const m = /^wbase_(\d+)$/.exec(String(b?.read_ref || ''))
          if (m) t.write_base_seq = Math.max(t.write_base_seq || 0, Number(m[1]))
        }
      }
      applyRevisionFields(t, ev)
    } else if (ev.type === 'evidence') {
      // S2.1b：证据事件重放（+ 同事件携带的操作终态）
      for (const e of (ev.evidences || [])) t.evidence = upsertById(t.evidence, e, 'evidence_id')
      if (ev.operation) t.operations = upsertById(t.operations, ev.operation, 'operation_id')
      applyRevisionFields(t, ev)
    } else if (ev.type === 'node_changed') {
      t.node = ev.node
      if (ev.revision != null) t.revision = ev.revision
    } else if (ev.type === 'route_changed') {
      if (ev.route) t.route = ev.route
      if (ev.goal != null) t.goal = ev.goal
      if (ev.goal_revision != null) t.goal_revision = ev.goal_revision
      // C 档：显式改路由后，旧推断证据必须在重放里也消失——否则删快照重建会「复活」
      // 一条已经不成立的推断（快照与事件不一致，正是 W1 窗口最容易骗人的地方）。
      if (ev.route_source) {
        t.route_source = ev.route_source
        if (ev.route_source !== 'inferred') delete t.route_evidence
      }
      applyRevisionFields(t, ev)
    } else if (ev.type === 'lifecycle') {
      // F2/F3/F4：事件是权威。lifecycle 事件必须能单独重建关闭语义，
      // 否则快照写失败后重建只会看到 lifecycle=completed，丢掉 incomplete/verification/unresolved。
      t.lifecycle = ev.lifecycle
      if (ev.node) t.node = ev.node
      if (ev.prev_node) {
        if (ev.lifecycle === 'completed') t.completed_from_node = ev.prev_node
        if (ev.lifecycle === 'cancelled') t.cancelled_from_node = ev.prev_node
      }
      // reopen 事件没有 closure_outcome；必须显式清掉上一段生命周期的关闭语义，
      // 否则删快照重建时 active 任务会带着旧的 incomplete/abandoned 记录。
      if (ev.lifecycle === 'active') {
        delete t.closure_outcome
        delete t.completion
        delete t.completed_at
        delete t.completed_from_node
        delete t.cancelled_from_node
      } else if (ev.closure_outcome) {
        t.closure_outcome = ev.closure_outcome
      }
      if (ev.lifecycle === 'completed') {
        const completedAt = ev.completed_at || ev.ts || null
        if (completedAt) t.completed_at = completedAt
        // 旧版 lifecycle=completed 事件可能没有 closure_outcome：重放必须保留「无法证明正常」标记，
        // 不能让 TTL 把仍有恢复义务的历史任务删掉。
        const closureRecorded = ev.closure_outcome != null
        t.completion = {
          ...(t.completion || {}),
          result: ev.closure_outcome === 'normal' ? 'completed' : 'incomplete',
          closure_outcome: ev.closure_outcome || 'legacy_unknown',
          normally_completed: ev.closure_outcome === 'normal',
          ...(closureRecorded ? {} : { legacy_unknown: true }),
          ...(ev.verification ? { verification: ev.verification } : {}),
          ...(Array.isArray(ev.verification_kinds) ? { verification_kinds: ev.verification_kinds } : {}),
          ...(Array.isArray(ev.unresolved) ? { unresolved: ev.unresolved } : {}),
          ...(ev.result_kind ? { result_kind: ev.result_kind } : {}),
          ...(ev.reason ? { note: ev.reason } : {}),
          ...(ev.verification_scope ? { verification_scope: ev.verification_scope } : {}),
          ...(ev.result_stale ? { result_stale: true, stale_reason: ev.stale_reason || null } : {}),
          ...(ev.verified_goal_revision != null ? { verified_goal_revision: ev.verified_goal_revision } : {}),
          ...(completedAt ? { completed_at: completedAt } : {}),
          ...(ev.prev_node ? { completed_from_node: ev.prev_node } : {}),
        }
      } else if (ev.lifecycle === 'cancelled') {
        if (ev.reason) t.cancel_reason = ev.reason
        if (Array.isArray(ev.abandoned_operations) && ev.abandoned_operations.length) {
          const ids = new Set(ev.abandoned_operations)
          t.operations = (t.operations || []).map(o => ids.has(o.operation_id)
            ? { ...o, state: 'abandoned', updated: ev.ts || o.updated, reason: 'cancel: outcome indeterminate, abandoned (cancel ≠ rollback)' }
            : o)
        }
      }
      applyRevisionFields(t, ev)
    }
  }
  if (t) t.event_count = events.length
  return t
}

export function rebuildTask(workspaceDir, taskId) {
  return replayTaskEvents(readEvents(workspaceDir, taskId))
}

// 按主键 upsert（事件重放用；保持原数组不变）
function upsertById(arr, item, key) {
  const list = Array.isArray(arr) ? arr.slice() : []
  if (!item) return list
  const i = list.findIndex(x => x[key] === item[key])
  if (i >= 0) list[i] = item; else list.push(item)
  return list
}

function applyRevisionFields(t, ev) {
  if (ev.revision != null) t.revision = ev.revision
  if (ev.node) t.node = ev.node
  if (ev.result_kind) t.result_kind = ev.result_kind
}

function writeTaskSnapshot(workspaceDir, task) {
  // LH-CA-01 v1.2 F2/F3：仅测试用快照写失败注入（ENOSPC），验证事件已提交但快照未落盘。
  if (process.env.MALONG_TEST_TASK_SNAPSHOT_FAIL === '1') {
    const e = new Error('injected task snapshot write failure')
    e.code = 'ENOSPC'
    throw e
  }
  ensureBase(workspaceDir)
  atomicWrite(taskPath(workspaceDir, task.task_id), JSON.stringify(task, null, 2), { fsync: true })
}

// 事件中的最新 revision（W1b 快照落后检测用）；无 revision 事件返回 null。
// 不取 max：GET 与 rebuild 必须用同一个「最后一条事件」口径，否则乱序/旧事件会把
// 重建 revision 降回旧值，后续 CAS 会从回退的 revision 继续。
function latestEventRevision(events) {
  let rev = null
  for (const ev of events) {
    const r = typeof ev.revision === 'number' ? ev.revision : (typeof ev.task?.revision === 'number' ? ev.task.revision : null)
    if (r != null) rev = r
  }
  return rev
}

export function getTask(workspaceDir, taskId) {
  const p = taskPath(workspaceDir, taskId)
  let snap = null
  if (existsSync(p)) {
    try { snap = JSON.parse(readFileSync(p, 'utf-8')) } catch {}
  }
  if (snap) {
    const events = readEvents(workspaceDir, taskId)
    const evRev = latestEventRevision(events)
    // W1b：快照落后于事件（快照写失败/丢失而事件已落盘）→ 必须重建，不得返回旧快照。
    // event_count 还覆盖「两个进程都写 revision=2、快照各只含自己操作」的 CAS 竞争窗口：
    // 事件数比快照多时重建，至少把事件日志里的两个操作都恢复出来。
    const countMatch = snap.event_count === events.length
    if (evRev == null || (typeof snap.revision === 'number' && snap.revision >= evRev && countMatch)) return snap
  }
  // W1/W2：快照缺失、损坏或落后 → 由事件重建并回填
  const rebuilt = rebuildTask(workspaceDir, taskId)
  if (rebuilt) { try { writeTaskSnapshot(workspaceDir, rebuilt) } catch {} }
  return rebuilt
}

export function putTask(workspaceDir, task, event = null) {
  const ev = event || { type: 'task_created', task }
  appendEventFile(workspaceDir, task.task_id, { ts: new Date().toISOString(), ...ev })
  // 以真实事件数为准：putTask 也被测试/兼容调用方当作追加事件使用，不能硬编码 1。
  task.event_count = readEvents(workspaceDir, task.task_id).length
  writeTaskSnapshot(workspaceDir, task)
  if (task.request_id) putRequestIndex(workspaceDir, task.request_id, task.task_id)
  return task
}

export function listTasks(workspaceDir) {
  const d = baseDir(workspaceDir)
  if (!existsSync(d)) return []
  const out = []
  for (const f of readdirSync(d)) {
    if (!f.endsWith('.json') || f === 'by-request.json') continue
    const id = f.slice(0, -5)
    try {
      let t = JSON.parse(readFileSync(join(d, f), 'utf-8'))
      // 第二轮审查：快照可能落后于事件（W1b）——与 getTask 同语义，用事件重建避免列表展示旧 revision。
      // event_count 覆盖同 revision 的竞争快照（两个进程各写 rev=2，快照只含自己的操作）。
      try {
        const events = readEvents(workspaceDir, id)
        const evRev = latestEventRevision(events)
        const countMismatch = t.event_count != null && t.event_count !== events.length
        if (evRev != null && typeof t.revision === 'number' && (t.revision < evRev || (t.revision === evRev && countMismatch))) {
          t = rebuildTask(workspaceDir, id) || t
        }
      } catch {}
      out.push(t)
    } catch {}
  }
  return out
}

// CAS 更新：expectedRevision 必须等于当前 revision，否则不写并返回冲突。
// mutate(next) 返回 { type, data }（决定事件类型与字段）。
export function updateTaskCas(workspaceDir, taskId, expectedRevision, mutate, eventType = 'mutation') {
  const cur = getTask(workspaceDir, taskId)
  if (!cur) return { ok: false, code: 'TASK_NOT_FOUND' }
  if (expectedRevision != null && cur.revision !== expectedRevision) {
    return { ok: false, code: 'REVISION_CONFLICT', current: cur.revision }
  }
  const next = { ...cur, materials: Array.isArray(cur.materials) ? cur.materials.slice() : [] }
  const ev = mutate(next) || {}
  next.revision = (cur.revision || 1) + 1
  appendEventFile(workspaceDir, taskId, {
    ts: new Date().toISOString(), type: ev.type || eventType, revision: next.revision, ...(ev.data || {}),
  })
  // 事件数用于读取时发现「两个进程都写同一 revision」的竞争快照；旧快照没有该字段则重建。
  next.event_count = (cur.event_count || 0) + 1
  writeTaskSnapshot(workspaceDir, next)
  return { ok: true, task: next }
}

export function putRequestIndex(workspaceDir, requestId, taskId) {
  ensureBase(workspaceDir)
  let idx = {}
  try { idx = JSON.parse(readFileSync(reqIndexPath(workspaceDir), 'utf-8')) } catch {}
  idx[requestId] = taskId
  atomicWrite(reqIndexPath(workspaceDir), JSON.stringify(idx, null, 2), { fsync: true })
}
export function findByRequestId(workspaceDir, requestId) {
  try { return JSON.parse(readFileSync(reqIndexPath(workspaceDir), 'utf-8'))[requestId] || null } catch { return null }
}

// 单命名空间目录的 TTL 清扫：终态任务超龄删；活跃任务永不自动删。
function pruneTaskDir(d, { maxAgeHours = 24, dryRun = false } = {}) {
  if (!existsSync(d)) return { pruned: 0, kept: 0, dry_run: dryRun }
  const cutoff = Date.now() - maxAgeHours * 3600 * 1000
  let pruned = 0, kept = 0
  const deletedIds = []
  for (const f of readdirSync(d)) {
    if (!f.endsWith('.json') || f === 'by-request.json') continue
    const p = join(d, f)
    let task = null
    try { task = JSON.parse(readFileSync(p, 'utf-8')) } catch {}
    // F7：TTL 决策也用权威事件重放，防止快照落后/损坏时误删仍有恢复义务的资产。
    try {
      const id0 = f.replace(/\.json$/, '')
      const rebuilt = replayTaskEvents(readEventLines(join(d, `${id0}.events.jsonl`)))
      if (rebuilt) task = rebuilt
    } catch {}
    // S3 审查修复：真实 Task 终态为 cancelled/completed（§7.1）；保留 done/abandoned 兼容旧数据
    // D-02：终态判据统一到 isTerminalLifecycle（与写守卫/活跃候选共用同一份定义）
    const terminal = task && isTerminalLifecycle(task.lifecycle)
    // LH-CA-01 v1.2 F7：incomplete/abandoned 恢复资产不随 TTL 自动删除。
    const recovery = task && hasRecoveryObligation(task)
    // 事件是权威；即使快照写失败/落后，也不能因旧快照 mtime 提前删掉刚关闭的任务。
    let tsMs = NaN
    try { tsMs = statSync(p).mtimeMs } catch {}
    try {
      const ep = join(d, `${id0}.events.jsonl`)
      const evMs = statSync(ep).mtimeMs
      if (!Number.isFinite(tsMs) || evMs > tsMs) tsMs = evMs
    } catch {}
    if (!terminal || recovery || !(tsMs < cutoff)) { kept++; continue }
    const id = f.replace(/\.json$/, '')
    if (!dryRun) {
      try { rmSync(p, { force: true }) } catch { kept++; continue }
      try { rmSync(join(d, `${id}.events.jsonl`), { force: true }) } catch {}
      deletedIds.push(id)
    }
    pruned++
  }
  // 清理指向已删任务的去重索引项（防 dedup 命中幽灵任务）
  if (!dryRun && deletedIds.length) {
    try {
      const idx = JSON.parse(readFileSync(join(d, 'by-request.json'), 'utf-8'))
      let changed = false
      for (const [k, v] of Object.entries(idx)) if (deletedIds.includes(v)) { delete idx[k]; changed = true }
      if (changed) atomicWrite(join(d, 'by-request.json'), JSON.stringify(idx, null, 2), { fsync: true })
    } catch {}
  }
  return { pruned, kept, dry_run: dryRun }
}

export function pruneTasks(workspaceDir, opts = {}) {
  return pruneTaskDir(baseDir(workspaceDir), opts)
}

// TTL 清扫全部 workspace 命名空间（health(action=cleanup) 的调用方）。
// 此前 pruneTasks 无调用方 → 终态任务快照永不自动清（债务③）。
export function pruneAllTaskNamespaces({ maxAgeHours = 24, dryRun = false, tasksRoot = null } = {}) {
  const root = tasksRoot || join(getStateDir(), TASK_ROOT)
  if (!existsSync(root)) return { pruned: 0, kept: 0, namespaces: 0, dry_run: dryRun }
  let pruned = 0, kept = 0, namespaces = 0
  for (const name of readdirSync(root)) {
    const d = join(root, name)
    try { if (!statSync(d).isDirectory()) continue } catch { continue }
    const r = pruneTaskDir(d, { maxAgeHours, dryRun })
    pruned += r.pruned; kept += r.kept; namespaces++
  }
  return { pruned, kept, namespaces, dry_run: dryRun }
}