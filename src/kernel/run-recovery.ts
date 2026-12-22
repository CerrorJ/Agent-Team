import { isTerminalExecution } from '../domain/run-state.js'
import { runSchema, taskSchema } from './business-contracts.js'
import { finishRoleTrial } from './role-trial-state.js'
import { finishRun, interruptRun, markUncertain } from './run-outcome.js'
import { neverLaunched } from './run-process-evidence.js'
import {
  recordSkillCleanupFailure,
  tryRemoveSharedRunSkills,
} from './run-skills.js'
import type { WorkspaceStore } from './workspace-store.js'

/**
 * 启动恢复：能证明 CLI 从未启动的执行直接按中断收尾，其余标为待确认，绝不自动重放。
 * 已经待确认的记录保持原样，等所有者对账。返回本次启动前遗留的待确认 Run。
 */
export const recoverRuns = (store: WorkspaceStore): Set<string> => {
  const uncertain = new Set<string>()
  for (const run of store.list('runs', runSchema)) {
    if (run.processState === 'uncertain') {
      uncertain.add(run.id)
      continue
    }
    if (!['preparing', 'running', 'stopping'].includes(run.status)) continue
    if (run.processState !== 'not_started' || !neverLaunched(store, run)) {
      markUncertain(store, run)
      uncertain.add(run.id)
      continue
    }
    const cleanupFailure = tryRemoveSharedRunSkills(run)
    store.transaction(() => {
      interruptRun({
        store,
        run,
        audit: {
          confirmedBy: { channel: 'kernel', identity: 'system' },
          evidence: 'not_started',
          note: '',
        },
      })
      if (cleanupFailure)
        recordSkillCleanupFailure(store, run.id, cleanupFailure)
    })
  }
  return uncertain
}

/** 退出时登记停止意图；尚未离开队列的执行直接取消。 */
export const requestRunStop = (store: WorkspaceStore, runId: string): void => {
  const run = store.get('runs', runId, runSchema)
  if (run.status === 'queued') return cancelQueuedRun(store, runId)
  if (run.status !== 'running' && run.status !== 'preparing') return
  store.transaction(() =>
    store.updateRun({ ...run, status: 'stopping', version: run.version + 1 }),
  )
}

export const cancelQueuedRun = (store: WorkspaceStore, runId: string): void => {
  const run = store.get('runs', runId, runSchema)
  store.transaction(() => {
    store.updateRun({
      ...run,
      status: 'cancelled',
      version: run.version + 1,
      endedAt: new Date().toISOString(),
      processState: 'confirmed_ended',
    })
    const task = store.get('tasks', run.taskId, taskSchema)
    finishRoleTrial(store, run, false)
    store.updateTask({ ...task, version: task.version + 1, status: 'ready' })
  })
}

/** 补写此前未能落库的结果；已有结论或正在等待人工的执行不再改动。 */
export const settleRun = (
  store: WorkspaceStore,
  runId: string,
  failureCode: string,
): void => {
  const run = store.get('runs', runId, runSchema)
  const inFlight = ['queued', 'preparing', 'running', 'stopping']
  if (isTerminalExecution(run.status) || run.processState === 'uncertain')
    return
  if (inFlight.includes(run.status)) finishRun({ store, runId, failureCode })
}

/** SQLite 自身的失败意味着后续状态都不可信，不能当作某个 Run 的问题。 */
export const isStorageFailure = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  if ((error as NodeJS.ErrnoException).code === 'ERR_SQLITE_ERROR') return true
  return isStorageFailure(error.cause)
}
