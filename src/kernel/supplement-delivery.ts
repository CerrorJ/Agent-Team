import type { Run, Task } from './business-contracts.js'
import type {
  SupplementDeliveryState,
  TaskSupplement,
} from './task-run-input-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 该次执行没有收到的消息：既不在它的输入快照里，也没有在执行中确认送达。 */
export const unsentSupplements = (
  supplements: TaskSupplement[] | undefined,
  run: Run,
): TaskSupplement[] => {
  const sent = new Set(run.supplementSnapshot?.map((entry) => entry.id))
  return (supplements ?? []).filter(
    ({ id, delivery }) =>
      !sent.has(id) &&
      !(delivery?.state === 'delivered' && delivery.runId === run.id),
  )
}

/** 送达结果不确定的消息仍要带上，同时提醒模型不要重复处理。 */
export const supplementMessage = ({
  text,
  delivery,
}: TaskSupplement): string =>
  delivery?.state === 'uncertain'
    ? `${text}\n（这条消息在上次执行中可能已经收到；如果已经处理过，不要重复执行。）`
    : text

/** 更新符合条件的消息状态并返回改动项；由调用方提供事务。 */
export const moveSupplements = (
  store: WorkspaceStore,
  task: Task,
  next: (entry: TaskSupplement) => SupplementDeliveryState | undefined,
): TaskSupplement[] => {
  const updatedAt = new Date().toISOString()
  const moved: TaskSupplement[] = []

  const supplements = task.supplements?.map((entry) => {
    const state = entry.delivery && next(entry)
    if (!entry.delivery || !state) return entry

    const changed = {
      ...entry,
      delivery: { ...entry.delivery, state, updatedAt },
    }

    moved.push(changed)
    return changed
  })

  if (supplements && moved.length)
    store.updateTask(
      { ...task, version: task.version + 1, supplements },
      'task.run_input_changed',
    )
  return moved
}

/** 执行段结束或内核重启后仍未有结论的消息：没写出的留给下次，写出过的只能算不确定。 */
export const abandonedState = ({
  delivery,
}: TaskSupplement): SupplementDeliveryState | undefined => {
  if (delivery?.state === 'pending') return 'deferred'
  return delivery?.state === 'sending' ? 'uncertain' : undefined
}
