import { randomUUID } from 'node:crypto'
import type { CliRunResult } from '../cli/types.js'
import {
  DISPATCH_TOOL,
  teamDispatchSchema,
  type TeamDispatch,
} from '../domain/team-dispatch.js'
import {
  assertExecutionTransition,
  isTerminalExecution,
} from '../domain/run-state.js'
import {
  runSchema,
  taskSchema,
  type Run,
  type Task,
} from './business-contracts.js'
import { createTaskRun } from './run-commands.js'
import { dispatchTarget, type TeamMember } from './team-roster.js'
import { dispatchRefusal, dispatchReturn } from './team-prompts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 续接主理人时保留的最近会话标识；没有可靠会话就不能把结果交回去。 */
interface LeadPause {
  store: WorkspaceStore
  run: Run
  segmentId: string
  sessionId: string
}

/**
 * 主理人的 CLI 已确认结束且请求派活：同一事务里登记等待、建立成员子任务并排队。
 * 交接关系全部落库，重启后由 advanceTeams 继续，不依赖内存收件箱。
 */
export const pauseForTeam = (input: {
  store: WorkspaceStore
  run: Run
  result: CliRunResult
}): boolean => {
  const { store, run, result } = input
  if (run.status === 'stopping' || run.teamRound === undefined) return false
  const request = requestedDispatch(result)
  if (!request) return false

  const segment = store.database
    .prepare(
      'SELECT id,session_id FROM execution_segments WHERE run_id=? ORDER BY rowid DESC LIMIT 1',
    )
    .get(run.id)

  const sessionId = result.sessionId ?? segment?.session_id
  if (!segment || typeof sessionId !== 'string' || !sessionId)
    throw new Error('HUMAN_SESSION_REQUIRED')
  store.transaction(() =>
    startDispatch(
      { store, run, sessionId, segmentId: String(segment.id) },
      request,
    ),
  )
  return true
}

const requestedDispatch = (result: CliRunResult): TeamDispatch | undefined => {
  if (result.teamDispatch) return result.teamDispatch

  const call = result.toolCalls?.find(
    (item) => item.toolName.replace(/^mcp__agent_team__/, '') === DISPATCH_TOOL,
  )

  if (!call) return undefined
  const parsed = teamDispatchSchema.safeParse(call.input)
  if (!parsed.success) throw new Error('TEAM_DISPATCH_INVALID')
  return parsed.data
}

const startDispatch = (pause: LeadPause, request: TeamDispatch): void => {
  const { store, run, sessionId, segmentId } = pause
  store.database
    .prepare(
      "UPDATE execution_segments SET ended_at=?,status='ended',session_id=? WHERE id=?",
    )
    .run(new Date().toISOString(), sessionId, segmentId)
  const round = (run.teamRound ?? 0) + 1
  assertExecutionTransition(run.status, 'waiting_team')

  const waiting: Run = {
    ...run,
    version: run.version + 1,
    status: 'waiting_team',
    processState: 'confirmed_ended',
    teamRound: round,
    continuation: null,
  }

  store.updateRun(waiting)
  const parent = store.get('tasks', run.taskId, taskSchema)
  if (round > parent.collaboration!.maxRounds)
    return failAtLimit(store, waiting)
  const target = dispatchTarget(store, parent, request.target)
  // 派活不合规时把原因交回主理人自行调整，不打断用户；轮次照计，避免反复无效派发。
  if ('refusal' in target)
    return resumeLead(store, waiting, {
      requestId: run.id,
      prompt: dispatchRefusal(target.refusal),
    })

  const child = memberTask({
    parent,
    target,
    request,
    leadRunId: run.id,
    round,
  })

  store.addTask(child)
  createTaskRun({
    store,
    task: child,
    baselineCommit: run.baselineCommit,
    source: waiting,
  })
}

const memberTask = (input: {
  parent: Task
  target: TeamMember & { replacedRoleId?: string }
  request: TeamDispatch
  leadRunId: string
  round: number
}): Task => {
  const { parent, target, request, leadRunId, round } = input
  return {
    id: randomUUID(),
    version: 1,
    projectId: parent.projectId,
    roleId: target.role.id,
    title: request.objective,
    goal: request.instruction,
    acceptanceCriteria:
      request.expectedOutput ?? '完成以上要求，并在回复中直接给出结论',
    parentTaskId: parent.id,
    purpose: 'task',
    engine: { cli: target.cli },
    dispatch: {
      leadRunId,
      round,
      review: request.review ?? false,
      returned: false,
      ...(target.replacedRoleId
        ? { replacedRoleId: target.replacedRoleId }
        : {}),
    },
    status: 'ready',
    createdAt: new Date().toISOString(),
  }
}

/** 每次调度检查一次：成员的执行有了结论，就把结果交回仍在等待的主理人。 */
export const advanceTeams = (store: WorkspaceStore): void => {
  for (const lead of store.list('runs', runSchema)) {
    if (lead.status !== 'waiting_team') continue

    const child = store
      .list('tasks', taskSchema)
      .find(
        (task) =>
          task.dispatch?.leadRunId === lead.id && !task.dispatch.returned,
      )

    const member = child && latestRun(store, child.id)
    if (!child || !member || !settled(member)) continue
    store.transaction(() => returnToLead(store, lead, { child, member }))
  }
}

/** 状态待确认的成员不算结束，等所有者对账后再交回。 */
const settled = (run: Run): boolean =>
  isTerminalExecution(run.status) && run.processState !== 'uncertain'

export const latestRun = (
  store: WorkspaceStore,
  taskId: string,
): Run | undefined =>
  store
    .list('runs', runSchema)
    .filter((run) => run.taskId === taskId)
    .at(-1)

const returnToLead = (
  store: WorkspaceStore,
  lead: Run,
  member: { child: Task; member: Run },
): void => {
  const round = (lead.teamRound ?? 0) + 1
  const parent = store.get('tasks', lead.taskId, taskSchema)
  if (round > parent.collaboration!.maxRounds) return failAtLimit(store, lead)
  const { child } = member
  store.updateTask({
    ...child,
    version: child.version + 1,
    dispatch: { ...child.dispatch!, returned: true },
  })

  const sent = new Set(lead.supplementSnapshot?.map((entry) => entry.id))

  const added = (parent.supplements ?? []).filter(
    (entry) => !sent.has(entry.id),
  )

  resumeLead(
    store,
    {
      ...lead,
      teamRound: round,
      ...(added.length ? { supplementSnapshot: parent.supplements } : {}),
    },
    {
      requestId: child.id,
      prompt: dispatchReturn({
        store,
        parent,
        ...member,
        messages: added.map((entry) => entry.text),
        lastRound: round >= parent.collaboration!.maxRounds,
      }),
    },
  )
}

const resumeLead = (
  store: WorkspaceStore,
  lead: Run,
  next: { requestId: string; prompt: string },
): void => {
  const segment = store.database
    .prepare(
      'SELECT session_id FROM execution_segments WHERE run_id=? ORDER BY rowid DESC LIMIT 1',
    )
    .get(lead.id)

  if (typeof segment?.session_id !== 'string')
    throw new Error('HUMAN_SESSION_REQUIRED')
  assertExecutionTransition(lead.status, 'queued')
  store.updateRun({
    ...lead,
    version: lead.version + 1,
    status: 'queued',
    processState: 'not_started',
    continuation: { ...next, sessionId: segment.session_id },
  })
}

/** 到达轮次上限由用户决定下一步；成员的结果仍保留，继续对话时会一并交给主理人。 */
const failAtLimit = (store: WorkspaceStore, lead: Run): void => {
  assertExecutionTransition(lead.status, 'failed')
  store.updateRun({
    ...lead,
    version: lead.version + 1,
    status: 'failed',
    failureCode: 'TEAM_ROUND_LIMIT',
    endedAt: new Date().toISOString(),
    continuation: null,
  })
  const parent = store.get('tasks', lead.taskId, taskSchema)
  store.updateTask({ ...parent, version: parent.version + 1, status: 'ready' })
}
