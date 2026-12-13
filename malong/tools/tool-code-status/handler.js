// code_status — S1 只读入口：任务/材料摘要（不持久化）。
import { makeError, envelope, getTask, listTasks, ensureTaskVersion, ACTIONS_NOTE, buildTaskNextAction, completionProjection, unknownTaskError, taskHeader, isTerminalLifecycle, isActiveLifecycle, projectWriteBases } from '../entry-shared.js'
import { existsSync } from 'node:fs'
import { capped } from '../../workflow/output-budget.js'
import { currentEvidence } from '../../workflow/evidence.js'
import { projectEffectiveState } from '../../workflow/effective-state.js'

export async function handle(args) {
  const workspaceDir = args?.workspace_dir
  if (typeof workspaceDir !== 'string' || !workspaceDir) {
    return makeError('missing_parameter', 'workspace_dir is required')
  }
  // Tier3：不存在的工作区不得假装「0 个任务的空项目」——路径打错与真没任务必须可区分
  if (!existsSync(workspaceDir)) {
    return makeError('invalid_input', `workspace_dir not found: ${workspaceDir}`)
  }

  const task_id = args?.task_id
  if (typeof task_id === 'string' && task_id) {
    const task = getTask(workspaceDir, task_id)
    if (!task) {
      return unknownTaskError(workspaceDir, task_id)
    }
    if (task.workspace_dir !== workspaceDir) {
      return makeError('task_workspace_mismatch', `task ${task_id} belongs to workspace_dir ${task.workspace_dir}, not ${workspaceDir}`, 'Retry with top-level workspace_dir="' + task.workspace_dir + '" — that is the workspace this task_id belongs to (searched: "' + workspaceDir + '").')
    }
    const ver = ensureTaskVersion(task)
    if (!ver.ok) {
      return makeError('task_version_unsupported', `task ${task_id} ${ver.message}`, 'Upgrade the server or start a new task with code_task.')
    }
    const mats = capped((task.materials || []).map(m => ({ read_ref: m.read_ref, locator: m.locator, symbol: m.symbol, canonical_path: m.canonical_path, file_version: m.file_version || null, symbol_version: m.symbol_version || null })), 50)
    // B03：写基准是恢复续写的关键状态；current=true/false/unknown 是观测结果，不是自动换基准。
    const wb = projectWriteBases(task, { workspaceDir, limit: 5 })
    // dogfood-050 P3：状态简报补 node/evidence/operations 摘要（旧只有材料列表，醒来后看不到任务态势）
    const evidence = Array.isArray(task.evidence) ? task.evidence : []
    // 14-B AC18：同 kind 按 scope 取代后投影（异 scope 证据独立可见，不再被同 kind 最新吞并）
    const evLatest = currentEvidence(task).map(ev => ({
      kind: ev?.kind || 'unknown',
      result: ev?.result ?? null,
      evidence_id: ev?.evidence_id ?? null,
      files: [...new Set((ev?.depends_on || []).filter(d => d?.file).map(d => d.file))].sort(),
    }))
    // WP01：有效状态取共享投影（与 read/control/check 同一实现）；observation 增 goal_revision/progress
    const p = projectEffectiveState(workspaceDir, task)
    const staleEvidence = p.freshness.stale_evidence
    const ops = Array.isArray(task.operations) ? task.operations : []
    const inFlight = p.in_flight ? p.in_flight.count : 0
    // 8-B：下一步按真实状态生成（lifecycle/result_kind/route），不再固定「S1 只读」
    const nextAction = buildTaskNextAction({ workspaceDir, task_id, task, p })
    // 14-B AC03：null = done 空动作；合同字段与说明由同一判定透出（与 read/check/control 同源）
    const completion = nextAction === null ? completionProjection({ workspaceDir, task, p }) : null
    const lastCheck = [...evidence].reverse().find(e => ['test', 'typecheck', 'lint'].includes(e.kind))
    const lastCheckFailed = !!lastCheck && lastCheck.result === 'failed'
    let nextStep
    if (completion) nextStep = completion.note
    else if (task.lifecycle === 'cancelled') nextStep = 'Task is cancelled (terminal); code_control(action=reopen) to continue, or start a new code_task.'
    else if (task.lifecycle === 'completed') {
      const outcome = task.completion?.closure_outcome || 'legacy_unknown'
      nextStep = outcome === 'incomplete'
        ? 'Task is closed INCOMPLETE (verification=' + (task.completion?.verification || 'unknown') + ', unresolved=' + ((task.completion?.unresolved || []).join(',') || 'unknown') + '): this is not a pass. Start a new code_task to finish the unmet work.'
        : outcome === 'normal'
          ? 'Task is completed normally; history stays readable. Start a new code_task for new work.'
          : 'Task is closed with closure_outcome=legacy_unknown (no normal-close record): history is readable, but this is NOT proof of a normal completion. Start a new code_task for new work.'
    } else if (isTerminalLifecycle(task.lifecycle)) {
      nextStep = 'Task is terminal (' + task.lifecycle + '); history stays readable. Start a new code_task for new work.'
    } else if (lastCheckFailed) {
      nextStep = 'Last check FAILED (' + lastCheck.kind + '): fix the code with code_patch, then re-run code_check (next_action has the exact args).'
    } else if (task.result_kind === 'partial') {
      nextStep = 'Unvalidated edit pending (result_kind=partial): validation is optional until you finish (next_action has the exact args), or code_read another candidate.'
    } else {
      nextStep = 'Follow next_action (structured args), or code_read another candidate.'
    }
    return envelope({
      // C 档：看任务的主入口必须带 route_source——否则「这条路由是猜的」只有创建那一刻看得到，
      // 之后回来查任务就无从分辨（这才是「做不到就说清楚」要防的漏）。
      task: taskHeader(task),
      observation: {
        summary: `Task ${task.task_id} (route=${task.route}, node=${task.node || 'n/a'}) holds ${task.materials.length} read material(s); evidence ${evLatest.length} current/${evidence.length} stored (stale ${staleEvidence.length}); operations ${ops.length}${inFlight ? ` (${inFlight} in-flight)` : ''}${mats.truncated ? ` (showing ${mats.items.length}, ${mats.omitted} more — expand by read_ref)` : ''}.`,
        node: task.node || null,
        result_stale: p.freshness.result_stale, task_evidence_stale: p.freshness.result_stale, stale_evidence: staleEvidence, stale_reason: p.freshness.stale_reason,
        goal_revision: p.goal_revision, progress: p.progress,
        // WP05：候选→阅读→支持结论链路指标（纯投影透出）
        pipeline: p.pipeline,
        evidence: { total: evidence.length, current: evLatest.length, latest: evLatest, stale_ids: staleEvidence, stale_evidence: staleEvidence },
        operations: { total: ops.length, in_flight: inFlight },
        write_bases: wb.items,
        write_bases_total: wb.total,
        write_bases_omitted: wb.omitted,
        write_bases_note: 'current compares the recorded file_version with current bytes; stale/false or unknown is NOT a ready base. Re-read the file or verify it yourself; do not auto-rebase.',
        ...(task.lifecycle === 'completed' ? {
          closure_outcome: task.completion?.closure_outcome || 'legacy_unknown',
          verification: task.completion?.verification || 'unknown',
          verification_kinds: task.completion?.verification_kinds || [],
          unresolved: task.completion?.unresolved || [],
          normally_completed: task.completion?.closure_outcome === 'normal',
        } : {}),
        goal: task.goal,
        materials: mats.items,
        materials_truncated: mats.truncated,
        read_refs: (task.materials || []).map(m => m.read_ref),
      },
      allowed_actions: [...new Set(['code_read', 'code_status', ...(lastCheckFailed ? ['code_patch'] : []), nextAction?.tool].filter(Boolean))],
      extra: {
        next_action: nextAction,
        ...(completion ? { progress: completion.progress, mechanical_requirements_met: completion.mechanical_requirements_met, goal_judgment: completion.goal_judgment } : {}),
        next_step: nextStep, actions_note: ACTIONS_NOTE,
      },
    })
  }

  const limit = args?.limit == null ? 20 : Number(args.limit)
  const offset = args?.offset == null ? 0 : Number(args.offset)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return makeError('invalid_input', 'limit must be an integer 1..100', 'Omit for the default 20.')
  }
  if (!Number.isInteger(offset) || offset < 0) {
    return makeError('invalid_input', 'offset must be a non-negative integer', 'Offset is a zero-based page start; omit for the first page.')
  }
  const list = listTasks(workspaceDir)
  // 累计列表：按 created 倒序（最新在前，缺 created 时稳定回落 task_id），再按 offset/limit 分页。
  const sorted = [...list].sort((a, b) => String(b.created || b.task_id).localeCompare(String(a.created || a.task_id)))
  const total = sorted.length
  const page = sorted.slice(offset, offset + limit)
  const tasks = { items: page, truncated: offset + page.length < total, omitted: Math.max(0, total - (offset + page.length)) }
  const nextOffset = offset + page.length < total ? offset + page.length : null
  // Q4/D7：active 只认显式 active；终态单列；未知/损坏 lifecycle 既不是 active 也不是终态，
  // 必须单列 unknown，不能像旧实现那样「非终态即 active」。
  const activeCount = list.filter(t => isActiveLifecycle(t.lifecycle)).length
  const unknownLifecycleCount = list.filter(t => !isTerminalLifecycle(t.lifecycle) && !isActiveLifecycle(t.lifecycle)).length
  const completedTasks = list.filter(t => t.lifecycle === 'completed')
  const normalCompleted = completedTasks.filter(t => t.completion?.closure_outcome === 'normal').length
  const incompleteCompleted = completedTasks.filter(t => t.completion?.closure_outcome === 'incomplete').length
  const legacyCompleted = completedTasks.length - normalCompleted - incompleteCompleted
  return envelope({
    task: null,
    observation: {
      summary: `${total} task(s) in this workspace (${activeCount} active${unknownLifecycleCount ? `, ${unknownLifecycleCount} unknown lifecycle` : ''}; completed: ${normalCompleted} normal / ${incompleteCompleted} incomplete${legacyCompleted ? ` / ${legacyCompleted} legacy` : ''})${tasks.truncated ? ` (showing ${page.length} from offset ${offset}; ${total} total)` : ''}.`,
      tasks: tasks.items.map(t => ({ task_id: t.task_id, route: t.route, node: t.node || null, lifecycle: t.lifecycle || null, created: t.created || null, goal: t.goal, materials: (t.materials || []).length, evidence: (t.evidence || []).length, revision: t.revision, ...(t.lifecycle === 'completed' ? { closure_outcome: t.completion?.closure_outcome || 'legacy_unknown', verification: t.completion?.verification || 'unknown', normally_completed: t.completion?.closure_outcome === 'normal' } : {}) })),
      tasks_truncated: tasks.truncated,
      tasks_total: total,
      tasks_offset: offset,
      tasks_limit: limit,
      tasks_shown: page.length,
      tasks_has_more: nextOffset != null,
      tasks_next_offset: nextOffset,
      active_count: activeCount,
      unknown_lifecycle_count: unknownLifecycleCount,
      lifecycle_counts: { active: activeCount, completed_normal: normalCompleted, completed_incomplete: incompleteCompleted, completed_legacy: legacyCompleted, cancelled: list.filter(t => t.lifecycle === 'cancelled').length, other_terminal: list.filter(t => ['done', 'abandoned'].includes(t.lifecycle)).length, unknown: unknownLifecycleCount },
    },
    allowed_actions: ['code_read'],
    extra: {
      next_action: !total
        ? { tool: 'code_task', args: { workspace_dir: workspaceDir }, requires_input: true, note: 'Call code_task {workspace_dir, goal} to start a task.' }
        : page.length === 0
          ? { tool: 'code_status', args: { workspace_dir: workspaceDir, limit, offset: 0 }, note: `Offset ${offset} is beyond the ${total} task(s); restart from offset=0 (or offset=${Math.max(0, total - limit)} for the last page).` }
          : nextOffset != null
            ? { tool: 'code_status', args: { workspace_dir: workspaceDir, limit, offset: nextOffset }, note: 'Next page of the task list.' }
            : { tool: 'code_status', args: { workspace_dir: workspaceDir }, requires_input: true, note: 'Pass an explicit task_id from tasks[] to inspect one task — code_read requires a task_id, so listing alone cannot feed it.' },
      next_step: total
        ? (page.length === 0
          ? `Offset ${offset} is beyond the ${total} task(s); use offset=0 for the first page or offset=${Math.max(0, total - limit)} for the last page.`
          : nextOffset != null
            ? `This page has more; pass offset=${nextOffset} (and the same limit) to continue.`
            : 'Pass task_id to inspect a specific task.')
        : 'Call code_task to start a task.',
      actions_note: ACTIONS_NOTE,
    },
  })
}