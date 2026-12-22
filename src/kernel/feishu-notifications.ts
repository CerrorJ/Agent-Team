import { createHash } from 'node:crypto'
import type { WorkspaceStore } from './workspace-store.js'
import { FeishuStore } from './feishu-store.js'
import type { FeishuBinding } from './feishu-contracts.js'
import type { FeishuTransport } from './feishu-transport.js'
import { taskStatusCard } from './feishu-card.js'
import { deliverNext, type FeishuDeliveryLedger } from './feishu-delivery.js'

/** 每次只投递一项；业务提交早于网络，失败重启后从持久投影游标对账。 */
export const flushFeishuNotification = async (options: {
  store: WorkspaceStore
  binding: FeishuBinding
  transport: FeishuTransport
  ledger: FeishuDeliveryLedger
}): Promise<void> =>
  deliverNext({
    ledger: options.ledger,
    transport: options.transport,
    ...workspaceDeliveries(options.store, options.binding),
    deliver: (pending) => deliver(options, pending),
  })

/** 绑定每次保存都会换版本，旧版本的失败不能影响新配置。 */
export const workspaceDeliveries = (
  store: WorkspaceStore,
  binding: FeishuBinding,
) => ({
  scope: `${binding.id}:${binding.version}`,
  pending: (deliverableOnly: boolean) =>
    new FeishuStore(store)
      .pending(binding, deliverableOnly)
      .map((item) => ({ ...item, key: item.taskId })),
})

const deliver = async (
  options: {
    store: WorkspaceStore
    binding: FeishuBinding
    transport: FeishuTransport
  },
  pending: ReturnType<FeishuStore['pending']>[number],
): Promise<void> => {
  const channel = new FeishuStore(options.store)

  const current = notificationContent(
    options.store,
    options.binding,
    pending.taskId,
  )

  if (pending.messageId) {
    await options.transport.update({
      messageId: pending.messageId,
      content: current,
    })
    channel.delivered({
      ...pending,
      bindingVersion: options.binding.version,
      messageId: pending.messageId,
    })
    return
  }

  const content = channel.createContent({
    ...pending,
    bindingVersion: options.binding.version,
    content: current,
  })

  const uuid = createHash('sha256')
    .update(
      `${options.binding.id}:${options.binding.version}:${pending.taskId}`,
    )
    .digest('hex')
    .slice(0, 50)

  const messageId = await options.transport.send({
    chatId: options.binding.chatId,
    content,
    uuid,
  })

  // 若重发使用的是旧正文，保留旧游标，下一轮补发最新状态至同一消息。
  channel.delivered({
    bindingVersion: options.binding.version,
    taskId: pending.taskId,
    sequence: content === current ? pending.sequence : 0,
    messageId,
  })
}

const notificationContent = (
  store: WorkspaceStore,
  binding: FeishuBinding,
  taskId: string,
): string => {
  const snapshot = store.snapshot()
  const task = snapshot.tasks.find((item) => item.id === taskId)
  if (!task) throw new Error('NOT_FOUND')
  const run = snapshot.runs.filter((item) => item.taskId === task.id).at(-1)

  const request = snapshot.humanRequests
    .filter((item) => item.runId === run?.id)
    .at(-1)

  return JSON.stringify(
    taskStatusCard({
      task,
      ...(run ? { run } : {}),
      ...(request ? { request } : {}),
      bindingVersion: binding.version,
    }),
  )
}
