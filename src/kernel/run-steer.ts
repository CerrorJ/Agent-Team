import { runSchema, taskSchema, type Run } from './business-contracts.js'
import { acceptsLiveInput } from './live-input.js'
import type { RunSteer } from './run-steer-contracts.js'
import { latestRun } from './team-dispatch.js'
import { addSupplement } from './task-run-input.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 先保存再送入：命令返回即表示消息不会丢失，是否送达看 delivery 的状态。 */
export const steerRun = (
  store: WorkspaceStore,
  command: RunSteer,
): { id: string } => {
  const run = store.get('runs', command.runId, runSchema)
  const task = store.get('tasks', run.taskId, taskSchema)

  addSupplement(store, task, command.message, () => {
    if (latestRun(store, task.id)?.id !== run.id) throw new Error('STALE_RUN')
    return {
      runId: run.id,
      state: receivesNow(store, run) ? 'pending' : 'deferred',
      updatedAt: new Date().toISOString(),
    }
  })
  return { id: run.id }
}

const receivesNow = (store: WorkspaceStore, run: Run): boolean =>
  ['preparing', 'running'].includes(run.status) &&
  acceptsLiveInput(store, run.id)
