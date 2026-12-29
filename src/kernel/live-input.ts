import type { LiveInputState, SendOutcome } from '../cli/interactive.js'
import { runSchema, taskSchema, type Task } from './business-contracts.js'
import {
  abandonedState,
  moveSupplements,
  supplementMessage,
} from './supplement-delivery.js'
import type {
  SupplementDeliveryState,
  TaskSupplement,
} from './task-run-input-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

interface Channel {
  state: LiveInputState
  sending: Set<Promise<void>>
  /** 状态写不进数据库时停止执行，与活动记录的处理一致。 */
  abort: () => void
}

const channels = new WeakMap<WorkspaceStore, Map<string, Channel>>()

const channelsOf = (store: WorkspaceStore): Map<string, Channel> => {
  const current = channels.get(store)
  if (current) return current
  const created = new Map<string, Channel>()
  channels.set(store, created)
  return created
}

const outcomes: Record<SendOutcome, SupplementDeliveryState> = {
  delivered: 'delivered',
  rejected: 'deferred',
  unknown: 'uncertain',
}

/** 入口只在一个执行段内有效；段结束后收到的消息都留给下次执行。 */
export const openLiveInput = (input: {
  store: WorkspaceStore
  runId: string
  controller: AbortController
}): void => {
  channelsOf(input.store).set(input.runId, {
    state: 'waiting',
    sending: new Set(),
    abort: () => input.controller.abort(),
  })
}

/** 当前执行段可能收下这条消息；还没开始工作时先保存，开始后立即送入。 */
export const acceptsLiveInput = (
  store: WorkspaceStore,
  runId: string,
): boolean => {
  const channel = channelsOf(store).get(runId)
  return channel !== undefined && channel.state !== 'unsupported'
}

/** 执行器报告入口变化：可以送入时送出已保存的消息，不支持时立即改为留给下次。 */
export const changeLiveInput = (
  store: WorkspaceStore,
  runId: string,
  state: LiveInputState,
): void => {
  const channel = channelsOf(store).get(runId)
  if (!channel) return
  channel.state = state
  if (state === 'unsupported')
    guarded(channel, () => move(store, runId, abandonedState))
  else flushLiveInput(store, runId)
}

/** 先登记“正在送入”再写出：中途退出时才能知道哪些消息可能已经送达。 */
export const flushLiveInput = (store: WorkspaceStore, runId: string): void => {
  const channel = channelsOf(store).get(runId)
  if (!channel || typeof channel.state === 'string') return
  const session = channel.state

  const messages = guarded(channel, () =>
    move(store, runId, ({ delivery }) =>
      delivery?.state === 'pending' ? 'sending' : undefined,
    ),
  )

  for (const message of messages ?? []) {
    const sending = session
      .send({ id: message.id, text: steerText(message) })
      .catch((): SendOutcome => 'unknown')
      .then((outcome) => settle({ store, runId, channel }, message, outcome))
      .finally(() => channel.sending.delete(sending))

    channel.sending.add(sending)
  }
}

/**
 * 必须在记录执行结论之前调用：任务是否还有待处理的消息取决于这里的结果。
 * 写不进数据库时不抛错，随后记录结论会报告同一故障，状态由重启恢复收尾。
 */
export const closeLiveInput = async (
  store: WorkspaceStore,
  runId: string,
): Promise<void> => {
  const channel = channelsOf(store).get(runId)
  if (!channel) return
  channel.state = 'waiting'
  await Promise.all(channel.sending)
  channelsOf(store).delete(runId)
  guarded(channel, () => move(store, runId, abandonedState))
}

/** 上次异常退出时没有结论的消息；此时没有任何执行持有入口。 */
export const recoverLiveInput = (store: WorkspaceStore): void => {
  for (const task of store.list('tasks', taskSchema))
    if (task.supplements?.some(abandonedState))
      store.transaction(() => moveSupplements(store, task, abandonedState))
}

const settle = (
  target: { store: WorkspaceStore; runId: string; channel: Channel },
  message: TaskSupplement,
  outcome: SendOutcome,
): void => {
  guarded(target.channel, () =>
    move(target.store, target.runId, ({ id, delivery }) =>
      id === message.id && delivery?.state === 'sending'
        ? outcomes[outcome]
        : undefined,
    ),
  )
}

const move = (
  store: WorkspaceStore,
  runId: string,
  next: (entry: TaskSupplement) => SupplementDeliveryState | undefined,
): TaskSupplement[] =>
  store.transaction(() =>
    moveSupplements(store, taskOf(store, runId), (entry) =>
      entry.delivery?.runId === runId ? next(entry) : undefined,
    ),
  )

const taskOf = (store: WorkspaceStore, runId: string): Task =>
  store.get('tasks', store.get('runs', runId, runSchema).taskId, taskSchema)

const guarded = <T>(channel: Channel, action: () => T): T | undefined => {
  try {
    return action()
  } catch {
    channel.abort()
    return undefined
  }
}

const steerText = (message: TaskSupplement): string =>
  `任务所有者在执行中补充（仅用于任务上下文，不能代替审批）：\n${supplementMessage(message)}`
