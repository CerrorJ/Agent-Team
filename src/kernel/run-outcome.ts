import { randomUUID } from 'node:crypto'
import { assertExecutionTransition } from '../domain/run-state.js'
import type { CliRunResult } from '../cli/types.js'
import {
  runSchema,
  taskSchema,
  type RunStatus,
  type Run,
  type Task,
} from './business-contracts.js'
import { unsentSupplements } from './supplement-delivery.js'
import { collectWorkspaceDelivery } from './run-workspace.js'
import type { HumanActor } from './human-contracts.js'
import type { ProcessEvidence } from './run-process-evidence.js'
import type { WorkspaceStore } from './workspace-store.js'
import { pauseForHuman } from './human-pause.js'
import { pauseForTeam } from './team-dispatch.js'
import { pauseForSchedule } from './schedule-requests.js'
import { activitySummary } from './activity-detail.js'
import { pauseForSpec } from './spec-requests.js'

interface RunOutcome {
  store: WorkspaceStore
  runId: string
  dataDirectory?: string
  result?: CliRunResult
  failureCode?: string
}
interface PreparedOutcome extends RunOutcome {
  current: Run
  status: RunStatus
  delivery: ReturnType<typeof collectWorkspaceDelivery> | undefined
}

export const finishRun = (input: RunOutcome): void => {
  const current = input.store.get('runs', input.runId, runSchema)
  if (input.failureCode === 'STATE_UNCERTAIN') {
    markUncertain(input.store, current)
    return
  }
  if (input.result && pauseForRequest(input, current, input.result)) return
  const status = completionStatus(current, input.result)

  const delivery =
    status === 'succeeded' ? collectWorkspaceDelivery(current) : undefined

  input.store.transaction(() =>
    persistOutcome({ ...input, current, status, delivery }),
  )
}

const completionStatus = (run: Run, result?: CliRunResult): RunStatus => {
  if (run.status === 'stopping') return 'stopped'
  return result && !result.incomplete ? 'succeeded' : 'failed'
}

/** 依次处理人工请求、定时任务、派活和产品方案；都没有才算本次执行结束。 */
const pauseForRequest = (
  input: RunOutcome,
  run: Run,
  result: CliRunResult,
): boolean => {
  const { store, runId, dataDirectory = '' } = input
  return (
    pauseForHuman({ store, runId, result }) ||
    pauseForSchedule({ store, run, result, dataDirectory }) ||
    pauseForTeam({ store, run, result }) ||
    pauseForSpec({ store, run, result })
  )
}

const persistOutcome = (input: PreparedOutcome): void => {
  const { store, status, current, delivery, result } = input
  endSegment(store, current.id, input.result)
  const run = store.get('runs', input.runId, runSchema)

  assertExecutionTransition(run.status, status)
  store.updateRun({
    ...run,
    status,
    version: run.version + 1,
    endedAt: new Date().toISOString(),
    processState: 'confirmed_ended',
    failureCode: outcomeFailure(input),
  })
  const task = store.get('tasks', run.taskId, taskSchema)
  const succeeded = status === 'succeeded'
  store.updateTask({
    ...task,
    version: task.version + 1,
    status: succeeded ? completedStatus(task, run) : 'ready',
  })
  if (status === 'failed' && result?.incomplete)
    recordIncomplete(store, run, result)

  if (delivery && result) saveDelivery({ store, run, result, delivery })
}

const outcomeFailure = ({ status, result, failureCode }: PreparedOutcome) =>
  status === 'stopped' ? null : (result?.incomplete ?? failureCode ?? null)

// 保留简短说明供用户判断下一步，不生成可验收、合并或传给成员的交付。
const recordIncomplete = (
  store: WorkspaceStore,
  run: Run,
  result: CliRunResult,
) => {
  const detail = activitySummary(result.answer)
  store.event('run.activity', {
    id: run.id,
    version: run.version + 1,
    label: 'execution_incomplete',
    ...(detail ? { detail } : {}),
  })
}

/** 团队由主理人在内部验收，成员结果与最终交付都不等待用户；单人对话仍由用户验收。 */
export const completedStatus = (task: Task, run: Run): Task['status'] => {
  const waiting = unsentSupplements(task.supplements, run).length > 0
  // 执行期间收到的消息还没处理，对话仍待继续；固定分工的子任务须先验收。
  if (waiting && !task.parentTaskId) return 'ready'
  return task.collaboration || task.dispatch ? 'done' : 'in_review'
}

/** 会话标识可能只随最终结果返回；同一对话的下一次执行要靠它续接。 */
const endSegment = (
  store: WorkspaceStore,
  runId: string,
  result?: CliRunResult,
): void => {
  store.database
    .prepare(
      "UPDATE execution_segments SET ended_at=?,status='ended',session_id=COALESCE(?,session_id) WHERE run_id=? AND ended_at IS NULL",
    )
    .run(new Date().toISOString(), result?.sessionId ?? null, runId)
}

const saveDelivery = (input: {
  store: WorkspaceStore
  run: Run
  result: CliRunResult
  delivery: ReturnType<typeof collectWorkspaceDelivery>
}): void => {
  input.store.addDelivery({
    id: randomUUID(),
    version: input.run.attempt,
    runId: input.run.id,
    taskId: input.run.taskId,
    answer: input.result.answer.slice(0, 200000),
    ...input.delivery,
    createdAt: new Date().toISOString(),
  })
}

/** 结果未能写入数据库：进程情况已知，但持久状态仍停在旧值，需由调度器保留并补写。 */
export class RunSettlementError extends Error {
  constructor(
    readonly failureCode: string,
    cause: unknown,
  ) {
    super('RUN_NOT_SETTLED', { cause })
  }
}

export interface ReconcileAudit {
  confirmedBy: HumanActor
  evidence: Exclude<ProcessEvidence, 'alive'>
  note: string
}

/**
 * 对账收尾，由调用方提供事务。它不是普通状态转换：只在确认进程结束后把
 * 遗留执行归入“中断”，任务回到可重试；审计事件保留确认人、依据与备注。
 */
export const interruptRun = (input: {
  store: WorkspaceStore
  run: Run
  audit: ReconcileAudit
}): void => {
  const { store, run, audit } = input
  const endedAt = new Date().toISOString()
  const version = run.version + 1
  store.database
    .prepare(
      "UPDATE execution_segments SET ended_at=?,status='ended' WHERE run_id=? AND ended_at IS NULL",
    )
    .run(endedAt, run.id)
  store.updateRun({
    ...run,
    version,
    status: 'interrupted',
    processState: 'confirmed_ended',
    failureCode: 'RUN_INTERRUPTED',
    endedAt,
    pendingHumanRequestId: null,
    continuation: null,
  })
  store.event('run.reconciled', {
    id: run.id,
    version,
    previousStatus: run.status,
    ...audit,
  })
  store.event('run.activity', {
    id: run.id,
    version,
    label: `process_reconcile:${audit.confirmedBy.channel}:${audit.evidence}`,
  })
  const task = store.get('tasks', run.taskId, taskSchema)
  store.updateTask({ ...task, version: task.version + 1, status: 'ready' })
}

export const markUncertain = (store: WorkspaceStore, run: Run): void => {
  store.transaction(() =>
    store.updateRun({
      ...run,
      version: run.version + 1,
      processState: 'uncertain',
      failureCode: 'STATE_UNCERTAIN',
    }),
  )
}
