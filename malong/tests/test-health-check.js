// test-health-check.js — 健康检查与用量统计（r34-fix 补测）
// 覆盖：readUsageStats 解析/聚合/success_rate 口径（error 不计成功）、runHealthCheck 检查项
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, rmSync, existsSync, utimesSync, symlinkSync, unlinkSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
let pass = 0, fail = 0
function assert(cond, msg) {
  if (cond) { pass++ } else { fail++; console.error('  FAIL:', msg) }
}
const hc = await import(pathToFileURL(join(__dirname, '..', 'health-check.js')).href)

const TMP = join(os.tmpdir(), 'opencode', 'health-check-test')
// ── 7-C（2026-10-07 专家复测 P1-B）：解析器/服务器运行身份核验 ──
{
  mkdirSync(TMP, { recursive: true })
  const semX = { getStatus: () => ({ current: 0, max: 3, queue: [] }) }
  const activeX = new Map()
  const svcBase = { getMode: () => 'rust-service', isRustService: () => true }

  // ① 有身份且一致 → PASS + 结构化 parser_identity
  const same = '/opt/malong/malong-parse'
  const ident = { endpoint: 'tcp=127.0.0.1:31001', connected: true, resolved_bin: same, resolved_bin_size: 100, resolved_bin_sha256: 'a'.repeat(64), daemon: { version: '0.5.0', pid: 42, uptime: 9, exe_path: same, exe_size: 100, exe_mtime_ms: 1, build_commit: 'abc1234' } }
  const r1 = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, parseService: { ...svcBase, getIdentity: async () => ident } })
  const p1 = r1.checks.find(c => c.name === 'Parse Service')
  assert(p1 && p1.status === 'PASS' && /daemon v0\.5\.0 pid=42/.test(p1.detail), '7-C 身份行 PASS 含 daemon 版本/pid（得 ' + p1?.status + ' | ' + p1?.detail + '）')
  assert(r1.parser_identity && r1.parser_identity.daemon?.exe_path === same && r1.parser_identity.drift?.detected === false, '7-C 结构化 parser_identity（得 ' + JSON.stringify(r1.parser_identity?.drift) + '）')

  // ⑦（2026-11-02 DSH 复验）：daemon 未注入 commit 时 build_commit 恒为 'unknown'——
  // 不能让它以一个「看起来像值」的字符串留在 parser_identity 里；也不能让 drift 判据依赖它。
  {
    const identU = { ...ident, daemon: { ...ident.daemon, build_commit: 'unknown' } }
    const rU = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, parseService: { ...svcBase, getIdentity: async () => identU } })
    const pU = rU.checks.find(c => c.name === 'Parse Service')
    const dU = rU.parser_identity?.daemon || {}
    assert(dU.build_commit === null, '⑦ 未注入 commit → build_commit 置 null（得 ' + JSON.stringify(dU.build_commit) + '）')
    assert(dU.build_commit_source === 'not_embedded', '⑦ 必须标明来源 not_embedded（得 ' + JSON.stringify(dU.build_commit_source) + '）')
    assert(rU.parser_identity?.drift?.detected === false, '⑦ drift 判据不依赖 build_commit（exe 一致即不报漂移）')
    assert(pU && pU.status === 'PASS' && !/commit=unknown/.test(pU.detail), '⑦ 日志不得出现 commit=unknown（得 ' + pU?.detail + '）')
  }

  // ⑧ 真注入了 commit → 保留原值并标明来源
  {
    const d1 = r1.parser_identity?.daemon || {}
    assert(d1.build_commit === 'abc1234' && d1.build_commit_source === 'embedded', '⑧ 注入 commit → 保留并标 embedded（得 ' + JSON.stringify({ c: d1.build_commit, s: d1.build_commit_source }) + '）')
  }

  // ② daemon 与可解析二进制不一致 → WARN drift（升级未生效可直接看见）
  const ident2 = { ...ident, daemon: { ...ident.daemon, exe_path: 'N:/old/malong-parse.exe' } }
  const r2 = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, parseService: { ...svcBase, getIdentity: async () => ident2 } })
  const p2 = r2.checks.find(c => c.name === 'Parse Service')
  assert(p2 && p2.status === 'WARN' && /differs/.test(p2.detail), '7-C drift → WARN（得 ' + p2?.status + ' | ' + p2?.detail + '）')
  assert(r2.parser_identity?.drift?.detected === true, '7-C drift 结构化标记')

  // ③ 旧 daemon（无 exe 字段）→ PASS + predates 提示（优雅降级）
  const ident3 = { ...ident, daemon: { version: '0.3.0', pid: 7, uptime: 1 } }
  const r3 = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, parseService: { ...svcBase, getIdentity: async () => ident3 } })
  const p3 = r3.checks.find(c => c.name === 'Parse Service')
  assert(p3 && p3.status === 'PASS' && /predates identity/.test(p3.detail), '7-C 旧 daemon 优雅降级（得 ' + p3?.detail + '）')

  // ⑤ 修复（2026-10-18）：符号链接/别名安装不得误报 DRIFT（daemon 自报 realpath，resolved_bin 是链接路径）
  {
    const realDir = join(TMP, 'real-bin')
    const linkDir = join(TMP, 'link-bin')
    mkdirSync(realDir, { recursive: true })
    writeFileSync(join(realDir, 'malong-parse'), 'bin')
    let linkOk = true
    try {
      try { rmSync(linkDir, { recursive: true, force: true }) } catch {}
      mkdirSync(linkDir, { recursive: true })
      try { unlinkSync(join(linkDir, 'malong-parse')) } catch {}
      symlinkSync(join(realDir, 'malong-parse'), join(linkDir, 'malong-parse'))
    } catch { linkOk = false }
    if (!linkOk) {
      console.log('  [NOT_RUN] 7-C 符号链接安装身份核验（本平台不允许创建符号链接）')
    } else {
      const ident5 = { ...ident, resolved_bin: join(linkDir, 'malong-parse'), resolved_bin_size: 3, daemon: { ...ident.daemon, exe_path: join(realDir, 'malong-parse'), exe_size: 3 } }
      const r5 = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, parseService: { ...svcBase, getIdentity: async () => ident5 } })
      const p5 = r5.checks.find(c => c.name === 'Parse Service')
      assert(p5 && p5.status === 'PASS' && r5.parser_identity?.drift?.detected === false, '7-C 符号链接安装不误报 DRIFT（得 ' + p5?.status + ' | ' + p5?.detail + '）')
      // 真正不同的二进制仍必须报 DRIFT（realpath 不放松判据）
      const ident6 = { ...ident5, daemon: { ...ident5.daemon, exe_path: join(realDir, 'other-parse') } }
      const r6 = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, parseService: { ...svcBase, getIdentity: async () => ident6 } })
      const p6 = r6.checks.find(c => c.name === 'Parse Service')
      assert(p6 && p6.status === 'WARN' && /differs/.test(p6.detail), '7-C realpath 后仍能识别真实漂移（得 ' + p6?.status + ' | ' + p6?.detail + '）')
    }
  }

  // ④ 无 getIdentity（旧 service）→ 不崩，回退 config
  const r4 = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, parseService: { ...svcBase, getConfigMode: () => 'uds=/tmp/x.sock' } })
  const p4 = r4.checks.find(c => c.name === 'Parse Service')
  assert(p4 && p4.status === 'PASS' && /uds=\/tmp\/x\.sock/.test(p4.detail), '7-C 旧 service 回退 config（得 ' + p4?.detail + '）')

  // ⑨ 0.6.4：同一构建的两份拷贝（不同路径、内容一致）→ 不报 DRIFT，给 path_note；
  // 内容不同 → 真漂移（sha 判据，不再只看路径）
  {
    const dirA = join(TMP, 'copy-a')
    const dirB = join(TMP, 'copy-b')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    const binA = join(dirA, 'malong-parse')
    const binB = join(dirB, 'malong-parse')
    writeFileSync(binA, 'same-binary-content')
    writeFileSync(binB, 'same-binary-content')
    const shaOf = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
    const ident9 = {
      ...ident,
      resolved_bin: binB,
      resolved_bin_size: statSync(binB).size,
      resolved_bin_sha256: shaOf(binB),
      daemon: { ...ident.daemon, exe_path: binA, exe_size: statSync(binA).size },
    }
    const r9 = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, parseService: { ...svcBase, getIdentity: async () => ident9 } })
    const p9 = r9.checks.find(c => c.name === 'Parse Service')
    assert(p9 && p9.status === 'PASS' && r9.parser_identity?.drift?.detected === false, `⑨ 同内容不同路径不报 DRIFT（得 ${p9?.status} | ${p9?.detail}）`)
    assert(/same binary at different path/.test(String(r9.parser_identity?.path_note)), `⑨ 必须给出 path_note（得 ${r9.parser_identity?.path_note}）`)

    const binC = join(dirB, 'malong-parse-other')
    writeFileSync(binC, 'diff-binary-content')
    const ident10 = { ...ident9, daemon: { ...ident9.daemon, exe_path: binC, exe_size: statSync(binC).size } }
    const r10 = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, parseService: { ...svcBase, getIdentity: async () => ident10 } })
    const p10 = r10.checks.find(c => c.name === 'Parse Service')
    assert(p10 && p10.status === 'WARN' && /different binary/.test(p10.detail) && r10.parser_identity?.drift?.detected === true, `⑨ 内容不同 → 真漂移 WARN（得 ${p10?.status} | ${p10?.detail}）`)
  }

  // ⑤ Server Identity（buildInfo）
  const r5 = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semX, activeRequests: activeX, log: () => {}, buildInfo: { version: '0.5.0', commit: 'deadbee', pid: 123, node: 'v22.0.0' } })
  const s5 = r5.checks.find(c => c.name === 'Server Identity')
  assert(s5 && s5.status === 'PASS' && /v0\.5\.0/.test(s5.detail) && /commit=deadbee/.test(s5.detail), '7-C Server Identity 行（得 ' + s5?.detail + '）')

  // ⑥ parse-client.describeIdentity 形状（未连接也可用）
  const pc = await import(pathToFileURL(join(__dirname, '..', 'parse-client.js')).href)
  const di = typeof pc.describeIdentity === 'function' ? await pc.describeIdentity() : null
  assert(di && typeof di.endpoint === 'string' && typeof di.connected === 'boolean' && 'resolved_bin' in di && 'daemon' in di, '7-C describeIdentity 形状（得 ' + JSON.stringify({ endpoint: di?.endpoint, connected: di?.connected }) + '）')
}

// ── 7-D（2026-10-07 专家复测 LH-002）：迁移状态行（incomplete → WARN + 重试指引；complete/无 → PASS）──
{
  mkdirSync(TMP, { recursive: true })
  const semY = { getStatus: () => ({ current: 0, max: 3, queue: [] }) }
  writeFileSync(join(TMP, 'state-migration.json'), JSON.stringify({ schema: 1, status: 'incomplete', attempts: 3, failed: [{ entry: '*', error: 'signal SIGABRT' }], legacy_dir: '/old', next_dir: TMP }))
  const rA = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semY, activeRequests: new Map(), log: () => {} })
  const mA = rA.checks.find(c => c.name === 'State Migration')
  assert(mA && mA.status === 'WARN' && /retry/i.test(mA.detail), '7-D incomplete → WARN + 重试指引（得 ' + mA?.status + ' | ' + mA?.detail + '）')
  writeFileSync(join(TMP, 'state-migration.json'), JSON.stringify({ schema: 1, status: 'complete', attempts: 1, moved: ['workspaces'], failed: [] }))
  const rB = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semY, activeRequests: new Map(), log: () => {} })
  const mB = rB.checks.find(c => c.name === 'State Migration')
  assert(mB && mB.status === 'PASS' && /complete/.test(mB.detail), '7-D complete → PASS（得 ' + mB?.detail + '）')
  rmSync(join(TMP, 'state-migration.json'), { force: true })
  const rC = await hc.runHealthCheck({ stateDir: TMP, workspacesDir: join(TMP, 'ws'), semaphore: semY, activeRequests: new Map(), log: () => {} })
  const mC = rC.checks.find(c => c.name === 'State Migration')
  assert(mC && mC.status === 'PASS', '7-D 无 marker → PASS（得 ' + mC?.detail + '）')
}

try { rmSync(TMP, { recursive: true, force: true }) } catch {}
mkdirSync(join(TMP, '.config', 'malong'), { recursive: true })

// ── readUsageStats：聚合与 success_rate ──
{
  const oldHome = process.env.HOME
  process.env.HOME = TMP
  const usagePath = join(TMP, '.config', 'malong', 'malong-usage.jsonl')
  const goodLines = [
    { ts: '2026-08-01T10:00:00Z', tool: 'read_symbol', success: true, status: 'ok', duration_ms: 10, metrics: { reads_saved: 3 } },
    { ts: '2026-08-01T11:00:00Z', tool: 'read_symbol', success: false, status: 'error', error_code: 'X', duration_ms: 5 },
    { ts: '2026-08-01T12:00:00Z', tool: 'edit_batch', success: false, status: 'crash', duration_ms: 20 },
    { ts: '2026-08-02T09:00:00Z', tool: 'read_symbol', success: true, status: 'ok', duration_ms: 15, metrics: { reads_saved: 5 } },
  ]
  writeFileSync(usagePath, goodLines.map(l => JSON.stringify(l)).join('\n') + '\nthis is not json\n')

  const s = hc.readUsageStats()
  assert(s.total_calls === 4, `忽略坏行，统计 4 条（实际 ${s.total_calls}）`)
  assert(s.success_rate === 0.5, `success_rate=2/4=0.5（error 不计成功，实际 ${s.success_rate}）`)
  assert(s.status_breakdown.ok === 2 && s.status_breakdown.error === 1 && s.status_breakdown.crash === 1, '状态分解 ok/error/crash')
  assert(s.total_duration_ms === 50, `总耗时 10+5+20+15=50（实际 ${s.total_duration_ms}）`)
  assert(s.value.reads_saved === 8, `metrics 聚合 reads_saved=3+5（实际 ${s.value.reads_saved}）`)
  assert(s.by_tool.read_symbol.calls === 3 && s.by_tool.read_symbol.ok === 2, '按工具聚合 read_symbol')
  assert(s.by_tool.read_symbol.avg_ms === 10, `avg_ms=(10+5+15)/3=10（实际 ${s.by_tool.read_symbol.avg_ms}）`)
  assert(s.period === '2026-08-01 ~ 2026-08-02', `period 首末日期（实际 ${s.period}）`)

  // 无文件 → null
  rmSync(usagePath, { force: true })
  assert(hc.readUsageStats() === null, '无 usage 文件返回 null')
  process.env.HOME = oldHome
}

// ── readUsageStats 空文件 ──
{
  const oldHome = process.env.HOME
  process.env.HOME = TMP
  const usagePath = join(TMP, '.config', 'malong', 'malong-usage.jsonl')
  writeFileSync(usagePath, '')
  const s = hc.readUsageStats()
  assert(s === null || s.total_calls === 0, '空文件返回 null 或 0 调用')
  process.env.HOME = oldHome
}

// ── runHealthCheck：状态聚合与 FAIL 触发 ok=false ──
{
  const mem = process.memoryUsage()
  const sem = {
    getStatus: () => ({ current: 2, max: 3, queue: [] }),
  }
  const active = new Map([
    ['r1', { name: 'edit_batch', startTime: Date.now() - 120000 }],
    ['r2', { name: 'read_symbol', startTime: Date.now() - 5000 }],
  ])
  const r = await hc.runHealthCheck({
    stateDir: TMP,
    workspacesDir: join(TMP, 'ws'),
    semaphore: sem,
    activeRequests: active,
    log: () => {},
  })
  const names = r.checks.map(c => c.name)
  assert(names.includes('Memory RSS'), '内存检查存在')
  assert(names.includes('Semaphore'), '信号量检查存在')
  assert(names.includes('Active Requests'), '卡死请求检查存在')
  const stuck = r.checks.find(c => c.name === 'Active Requests')
  assert(stuck.status === 'WARN' && stuck.detail.includes('edit_batch'), '>60s 请求标记 WARN 且列出工具')
  assert(names.includes('stateDir writable'), 'stateDir 可写检查')
  assert(r.checks.every(c => c.status), '所有检查都有状态')

  // 死锁检测
  const dead = await hc.runHealthCheck({
    stateDir: TMP, workspacesDir: join(TMP, 'ws'),
    semaphore: { getStatus: () => ({ current: 4, max: 3, queue: [] }) },
    activeRequests: new Map(), log: () => {},
  })
  const semCheck = dead.checks.find(c => c.name === 'Semaphore')
  assert(semCheck.status === 'FAIL', 'current>max 标记死锁 FAIL')

  // R2: 槽位泄漏探针——activeWeight < current → FAIL（weight 感知）
  {
    const leak = await hc.runHealthCheck({
      stateDir: TMP, workspacesDir: join(TMP, 'ws'),
      semaphore: { getStatus: () => ({ current: 2, max: 3, queue: [] }) },
      activeRequests: new Map([['r1', { name: 'read_symbol', startTime: Date.now() }]]),
      log: () => {},
    })
    const lc = leak.checks.find(c => c.name === 'Semaphore')
    assert(lc.status === 'FAIL' && lc.detail.includes('leaked'), `泄漏探针 FAIL（${lc.detail}）`)
  }

  // R2: weight 模型合法并行不误报——activeWeight === current 不触发泄漏
  {
    const ok = await hc.runHealthCheck({
      stateDir: TMP, workspacesDir: join(TMP, 'ws'),
      semaphore: { getStatus: () => ({ current: 3, max: 3, queue: [] }) },
      activeRequests: new Map([['r1', { name: 'reindex', startTime: Date.now(), weight: 3 }]]),
      log: () => {},
    })
    const oc = ok.checks.find(c => c.name === 'Semaphore')
    assert(oc.status === 'PASS', `weight 3 单请求占满 3 槽不误报（${oc.detail}）`)
  }

  // r48: DB integrity 恒 WARN 回归——workspaces 有 db 文件时不得抛 "cannot scan: Database is not defined"
  //（原代码引用未定义变量 Database → ReferenceError 被 catch 吞 → 永假 WARN）
  {
    const wsDir = join(TMP, 'ws-real')
    try { rmSync(wsDir, { recursive: true, force: true }) } catch {}
    mkdirSync(join(wsDir, 'w1'), { recursive: true })
    writeFileSync(join(wsDir, 'w1', 'code-index.db'), 'not a real db')
    const r2 = await hc.runHealthCheck({
      stateDir: TMP, workspacesDir: wsDir, semaphore: sem, activeRequests: active, log: () => {},
    })
    const dbc = r2.checks.find(c => c.name === 'DB integrity')
    assert(dbc && !String(dbc.detail).includes('cannot scan'), `DB integrity 不再恒 WARN cannot scan（得 ${dbc?.status} | ${dbc?.detail}）`)
    try { rmSync(wsDir, { recursive: true, force: true }) } catch {}
  }
}

// ── r10d：单一数据源——legacy（旧路径/通天侧旧版进程）存在也不并入统计（替代旧 Y001 债务3 双路径聚合）──
{
  const oldHome = process.env.HOME
  const dup = join(os.tmpdir(), 'opencode', 'health-check-dup')
  try { rmSync(dup, { recursive: true, force: true }) } catch {}
  mkdirSync(join(dup, '.config', 'malong'), { recursive: true })
  mkdirSync(join(dup, '.config', 'opencode'), { recursive: true })
  process.env.HOME = dup
  const entry = (tool, status, dur) => ({ ts: '2026-08-01T10:00:00Z', tool, success: status === 'ok', status, duration_ms: dur })
  writeFileSync(join(dup, '.config', 'malong', 'malong-usage.jsonl'), [entry('health', 'ok', 8), entry('edit_batch', 'ok', 100)].map(l => JSON.stringify(l)).join('\n') + '\n')
  writeFileSync(join(dup, '.config', 'opencode', 'malong-usage.jsonl'), [entry('read_symbol', 'ok', 10), entry('reindex', 'ok', 3), entry('read_symbol', 'error', 5)].map(l => JSON.stringify(l)).join('\n') + '\n')
  const s = hc.readUsageStats()
  assert(s.total_calls === 2, `只统计新路径 2 条（得 ${s.total_calls}）`)
  assert(s.by_tool.health.calls === 1 && s.by_tool.edit_batch.calls === 1, `by_tool 不含 legacy 工具（得 ${JSON.stringify(Object.keys(s.by_tool))}）`)
  assert(!s.by_tool.read_symbol && !s.by_tool.reindex, 'legacy 数据不混入')
  process.env.HOME = oldHome
  try { rmSync(dup, { recursive: true, force: true }) } catch {}
}

// ── Y002-S0 复盘：大 usage 文件不爆栈（旧实现 `push(...arr)` 对 25 万行 spread
// 触发 Maximum call stack size exceeded 被 catch{} 吞掉——旧路径数据从未进聚合） ──
{
  const oldHome = process.env.HOME
  const big = join(os.tmpdir(), 'opencode', 'health-check-big')
  try { rmSync(big, { recursive: true, force: true }) } catch {}
  mkdirSync(join(big, '.config', 'malong'), { recursive: true })
  mkdirSync(join(big, '.config', 'opencode'), { recursive: true })
  process.env.HOME = big
  writeFileSync(join(big, '.config', 'malong', 'malong-usage.jsonl'), '')
  const n = 150000
  const lines = []
  for (let i = 0; i < n; i++) {
    lines.push(JSON.stringify({ ts: '2026-08-01T10:00:00Z', tool: 'read_symbol', success: true, status: 'ok', duration_ms: 1 }))
  }
  writeFileSync(join(big, '.config', 'malong', 'malong-usage.jsonl'), lines.join('\n') + '\n')
  const s = hc.readUsageStats()
  assert(s !== null && s.total_calls === n, `15 万行新路径不爆栈全量统计（得 ${s?.total_calls}，期望 ${n}）`)
  assert(s.by_tool.read_symbol.calls === n, `by_tool 计数完整（得 ${s?.by_tool?.read_symbol?.calls}）`)
  process.env.HOME = oldHome
  try { rmSync(big, { recursive: true, force: true }) } catch {}
}

try { rmSync(TMP, { recursive: true, force: true }) } catch {}

// ── R22-㉑ Y004 门禁：health action=matrix 查工具边界判据 ──
// docs/ 仅工作区维护（OSS 清理后不入库），CI checkout 无 Y004 矩阵 →
// 降级断言 matrix_unavailable 的正确形态，避免依赖本地产物
{
  const { handle } = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-health', 'handler.js')).href)
  const ctx = { runHealthCheck: () => ({ status: 'ok', checks: [] }), stateDir: TMP }
  const r = await handle({ action: 'matrix', tool: 'read_symbol' }, ctx)
  if (r.error === 'matrix_unavailable') {
    console.log(`  ⚠ NOT_RUN: Y004 矩阵断言 7 条（matrix_unavailable: ${r.message}）`)
  } else {
    assert(r.registered === true, `matrix 命中已登记工具 read_symbol（得 ${JSON.stringify(r)}）`)
    assert(typeof r.coverage === 'string' && r.coverage.includes('test-'), `coverage 列含测试引用（得 ${r.coverage}）`)
    assert(typeof r.residual_risk === 'string' && r.residual_risk.length > 0, `residual_risk 列非空（得 ${r.residual_risk}）`)
    const miss = await handle({ action: 'matrix', tool: 'not_a_real_tool' }, ctx)
    assert(miss.registered === false, `未登记工具返回 registered:false（得 ${JSON.stringify(miss)}）`)
    assert(typeof miss.next_step === 'string' && /register/i.test(miss.next_step), `未登记给出登记引导（得 ${miss.next_step}）`)
    const noArg = await handle({ action: 'matrix' }, ctx)
    assert(noArg.error === 'missing_parameter', `缺 tool 参数报 missing_parameter（得 ${JSON.stringify(noArg)}）`)
    // 完整性：44 工具全登记（防未来新增/漏登记）
    const { readdirSync, readFileSync } = await import('node:fs')
    const toolsDir = join(__dirname, '..', 'tools')
    const names = []
    for (const d of readdirSync(toolsDir)) {
      if (!d.startsWith('tool-')) continue
      const m = JSON.parse(readFileSync(join(toolsDir, d, 'manifest.json'), 'utf8'))
      names.push(m.name)
    }
    let missingT = []
    for (const nm of names) {
      const mr = await handle({ action: 'matrix', tool: nm }, ctx)
      if (mr.registered !== true) missingT.push(nm)
    }
    assert(missingT.length === 0, `全部 ${names.length} 工具已登记 Y004，缺: ${missingT.join(',')}`)
  }

  // 三轮→四轮审查修复：readdirSync(toolsDir) 失败（EACCES/文件而非目录）→ FAIL 标记且不崩溃（v2 门控不 early return）
  {
    mkdirSync(TMP, { recursive: true })
    const toolsFile = join(TMP, 'tools-as-file')
    writeFileSync(toolsFile, 'not a dir')
    const r = await hc.runHealthCheck({
      stateDir: TMP, toolsDir: toolsFile, workspacesDir: join(TMP, 'ws'),
      log: () => {},
    })
    const mf = r.checks.find(c => c.name === 'Tool manifests')
    assert(mf && mf.status === 'FAIL', `toolsDir 为文件时 FAIL 标记（得 ${JSON.stringify(mf)}）——旧 return results 引用未定义变量会 ReferenceError`)
    assert(r.checks.some(c => c.name === 'Schema version'), 'readdir 失败不跳过后续检查（v2 门控）')
    rmSync(toolsFile, { force: true })
  }
}

// ── D：health cleanup 必须顺带清理超龄终态 entry-tasks（此前 pruneTasks 无调用方 → 永不自动清）──
{
  const entryStore = await import(pathToFileURL(join(__dirname, '..', 'tools', 'entry-store.js')).href)
  const healthMod = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-health', 'handler.js')).href)
  process.env.MALONG_STATE_DIR = join(TMP, 'state-health')
  const WS2 = join(TMP, 'ws-entry'); mkdirSync(WS2, { recursive: true })
  const doneTask = { task_id: 'task_old', revision: 1, lifecycle: 'completed', node: 'done', materials: [], completion: { closure_outcome: 'normal' }, workspace_dir: WS2 }
  entryStore.putTask(WS2, doneTask, { type: 'task_created', task: doneTask })
  const snap = join(process.env.MALONG_STATE_DIR, 'entry-tasks', entryStore.wsHash(WS2), 'task_old.json')
  const old = Date.now() / 1000 - 3600 * 73 // 73h（cutoff 72h）：防止 utimes 与 prune 同毫秒导致边界毛刺
  utimesSync(snap, old, old)
  // 失败路径（live 复验修正）：jobs 写在 host-config getStateDir()，而非传入的 context.stateDir（此处 TMP 为诱饵）——
  // 旧接线 pruneJobs(context.stateDir) 对诱饵目录找不到 jobs/，静默 pruned:0，超龄终态 job 永不清理
  const jobDir = join(process.env.MALONG_STATE_DIR, 'jobs', 'deadbeef0000')
  mkdirSync(jobDir, { recursive: true })
  const oldJob = join(jobDir, 'job_old_terminal.json')
  writeFileSync(oldJob, JSON.stringify({ job_id: 'job_old_terminal', state: 'failed', created: '2026-01-01T00:00:00.000Z', finished: '2026-01-01T00:00:01.000Z' }))
  const r = await healthMod.handle({ action: 'cleanup', dry_run: false, max_age_days: 3 }, {
    runHealthCheck: hc.runHealthCheck, stateDir: TMP, workspacesDir: join(TMP, 'ws'), codeIndexService: {},
  })
  assert(r?.entry_tasks?.pruned >= 1, `cleanup 顺带清理 entry-tasks（得 ${JSON.stringify(r?.entry_tasks)}）`)
  assert(!existsSync(snap), '超龄终态任务快照已删除')
  assert(r?.jobs_pruned?.pruned >= 1, `cleanup prune 的是 getStateDir() 下的 jobs（得 ${JSON.stringify(r?.jobs_pruned)}）`)
  assert(!existsSync(oldJob), '超龄终态 job 记录已删除（context.stateDir 为诱饵也不影响）')
  delete process.env.MALONG_STATE_DIR
}

// ── S3：库列表 >10 条 → 截断 top-10 + omitted 计数 ──
{
  const WSROOT = join(TMP, 'many-ws')
  for (let i = 0; i < 12; i++) {
    const d = join(WSROOT, 'w' + String(i).padStart(2, '0'))
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'code-index.db'), '')
  }
  const r = await hc.runHealthCheck({
    stateDir: TMP,
    workspacesDir: WSROOT,
    semaphore: { getStatus: () => ({ current: 0, max: 3, queue: [] }) },
    activeRequests: new Map(),
    log: () => {},
  })
  const dbCheck = r.checks.find(c => c.name === 'Workspace databases')
  assert(dbCheck?.databases?.length === 10 && dbCheck.databases_omitted === 2, `S3 库列表截断 top-10（得 ${dbCheck?.databases?.length}/${dbCheck?.databases_omitted}）`)
}

// ── 健康默认 compact：PASS 只留计数，FAIL/INFO 保留；detail="full" 才全量 ──
{
  const healthMod = await import(pathToFileURL(join(__dirname, '..', 'tools', 'tool-health', 'handler.js')).href)
  const checks = Array.from({ length: 9 }, (_, i) => ({ name: 'pass' + i, status: 'PASS', detail: 'ok' }))
  checks.push({ name: 'bad', status: 'FAIL', detail: 'boom' })
  checks.push({ name: 'Workspace databases', status: 'INFO', detail: '2 database(s)', databases: [{}, {}], databases_omitted: 0 })
  const mock = async () => ({
    status: 'warn', checks,
    parser_identity: {
      resolved_bin_sha256: 'x'.repeat(64), drift: { detected: false },
      daemon: {
        exe_path: '/x/malong-parse',
        cache: { entries: 10, hits: 5, misses: 5, hit_ratio: 0.5, total_memory_bytes: 999 },
        source_cache: { entries: 3, hits: 2, misses: 1, hot_files: [{ path: 'a' }] },
        stats: { by_language: { javascript: 3 }, symbol_counts: { '0_10': 7 }, hot_files: [{ path: 'b' }] },
      },
    },
  })
  const compact = await healthMod.handle({ action: 'check' }, { runHealthCheck: mock, stateDir: TMP })
  assert(compact.checks_summary?.total === 11 && compact.checks_summary?.pass === 9 && compact.checks_summary?.fail === 1, `health compact 计数（得 ${JSON.stringify(compact.checks_summary)}）`)
  assert(compact.checks.length === 11 && compact.checks.some(c => c.name === 'bad') && compact.checks.some(c => c.name === 'Workspace databases'), `health compact 保留全部检查名（得 ${JSON.stringify(compact.checks.map(c => c.name))}）`)
  assert(compact.checks.find(c => c.name === 'pass0')?.detail === undefined, 'health compact 的 PASS 只留 name/status')
  assert(compact.checks.find(c => c.name === 'Workspace databases')?.databases === undefined && compact.checks.find(c => c.name === 'Workspace databases')?.databases_count === 2, 'health compact 折叠 databases 列表')
  assert(compact.parser_identity?.daemon?.source_cache?.hot_files === undefined && compact.parser_identity?.daemon?.source_cache?.hot_files_omitted === 1, 'health compact 折叠 parser hot_files')
  assert(compact.parser_identity?.daemon?.cache?.total_memory_bytes === undefined && compact.parser_identity?.daemon?.cache?.entries === 10, 'trial2 health compact 收编 daemon.cache 明细（保留计数）')
  assert(compact.parser_identity?.daemon?.stats?.symbol_counts === undefined && compact.parser_identity?.daemon?.stats?.by_language?.javascript === 3, 'trial2 health compact 收编 daemon.stats（保留 by_language）')
  assert(compact.parser_identity?.daemon?.exe_path === undefined && compact.parser_identity?.resolved_bin_sha256 === undefined, 'trial2 health compact（无漂移）去掉 exe 路径/二进制哈希')
  const mockDrift = async () => ({ status: 'warn', checks, parser_identity: { drift: { detected: true }, daemon: { exe_path: '/x/malong-parse', source_cache: { hot_files: [{ path: 'a' }] }, stats: { hot_files: [] } } } })
  const compactDrift = await healthMod.handle({ action: 'check' }, { runHealthCheck: mockDrift, stateDir: TMP })
  assert(compactDrift.parser_identity?.daemon?.exe_path === '/x/malong-parse', 'trial2 health compact（有漂移）保留 exe 路径全量定位')
  const full = await healthMod.handle({ action: 'check', detail: 'full' }, { runHealthCheck: mock, stateDir: TMP })
  assert(full.checks.length === 11 && full.checks_summary === undefined, 'health detail=full 返回全量检查')
  assert(full.parser_identity?.daemon?.cache?.total_memory_bytes === 999, 'trial2 health detail=full 保留 parser 全量明细')
}

try { rmSync(TMP, { recursive: true, force: true }) } catch {}

console.log(`== test-health-check: ${pass} passed, ${fail} failed ==`)
if (fail > 0) process.exit(1)
