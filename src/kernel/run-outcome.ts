import { randomUUID } from 'node:crypto'
import { assertExecutionTransition } from '../domain/run-state.js'
import type { CliRunResult } from '../cli/types.js'
import {
  runSchema,
  taskSchema,
  type RunStatus,
  type Run,
} from './business-contracts.js'
import { collectWorkspaceDelivery } from './run-workspace.js'
import type { HumanActor } from './human-contracts.js'
import type { ProcessEvidence } from './run-process-evidence.js'
import { trialSucceeded } from './role-trial-files.js'
import { finishRoleTrial } from './role-trial-state.js'
import type { WorkspaceStore } from './workspace-store.js'
import { pauseForHuman } from './human-pause.js'

interface RunOutcome {
  store: WorkspaceStore
  runId: string
  result?: CliRunResult
  failureCode?: string
}
interface PreparedOutcome extends RunOutcome {
  current: Run
  stopped: boolean
  delivery: ReturnType<typeof collectWorkspaceDelivery> | undefined
}

export const finishRun = (input: RunOutcome): void => {
  const current = input.store.get('runs', input.runId, runSchema)
  if (input.failureCode === 'STATE_UNCERTAIN') {
    markUncertain(input.store, current)
    return
  }
  if (
    input.result &&
    pauseForHuman({
      store: input.store,
      runId: input.runId,
      result: input.result,
    })
  )
    return
  const stopped = current.status === 'stopping'

  const effective =
    !stopped && input.result && !trialSucceeded(current, input.result.answer)
      ? {
          store: input.store,
          runId: input.runId,
          failureCode: 'ROLE_TRIAL_OUTPUT_INVALID',
        }
      : input

  const delivery =
    effective.result && !stopped ? collectWorkspaceDelivery(current) : undefined

  input.store.transaction(() =>
    persistOutcome({ ...effective, current, stopped, delivery }),
  )
}

const persistOutcome = (input: PreparedOutcome): void => {
  const { store, stopped, current, delivery } = input
  store.database
    .prepare(
      "UPDATE execution_segments SET ended_at=?,status='ended' WHERE run_id=? AND ended_at IS NULL",
    )
    .run(new Date().toISOString(), current.id)
  const run = store.get('runs', input.runId, runSchema)

  const status: RunStatus = stopped
    ? 'stopped'
    : input.result
      ? 'succeeded'
      : 'failed'

  assertExecutionTransition(run.status, status)
  store.updateRun({
    ...run,
    status,
    version: run.version + 1,
    endedAt: new Date().toISOString(),
    processState: 'confirmed_ended',
    failureCode: stopped ? null : (input.failureCode ?? null),
  })
  const task = store.get('tasks', run.taskId, taskSchema)
  const succeeded = status === 'succeeded'
  store.updateTask({
    ...task,
    version: task.version + 1,
    status: succeeded
      ? run.purpose === 'role_trial'
        ? 'done'
        : 'in_review'
      : 'ready',
  })
  finishRoleTrial(store, run, succeeded, input.failureCode)
  if (succeeded && delivery && input.result)
    saveDelivery({ store, run, result: input.result, delivery })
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
  finishRoleTrial(store, run, false, 'RUN_INTERRUPTED')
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
