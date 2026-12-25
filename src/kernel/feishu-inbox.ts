import { conversationCard } from './feishu-projection.js'
import { DispatchNotice, dispatchFeishuMessage } from './feishu-dispatch.js'
import { readFeishuMessage, type FeishuMessage } from './feishu-messages.js'
import type { FeishuBinding } from './feishu-contracts.js'
import type { FeishuTransport } from './feishu-transport.js'
import { ProjectFeishuStore } from './project-feishu-store.js'
import { publicError } from './public-errors.js'
import { runSchema } from './business-contracts.js'
import { stableUuid } from './stable-uuid.js'
import type { WorkspaceService } from './workspace-service.js'
import type { WorkspaceStore } from './workspace-store.js'

interface InboxContext {
  store: WorkspaceStore
  service: WorkspaceService
  binding: FeishuBinding
  roleId: string
  transport: FeishuTransport
}

/**
 * 处理一条飞书消息。业务状态同步写完才返回，SDK 随后确认收到；
 * 回话与旧卡片收尾只是告知，失败不影响已经开始的执行。
 */
export const receiveFeishuMessage = async (
  context: InboxContext,
  raw: unknown,
): Promise<void> => {
  const message = readFeishuMessage(raw, context.binding)
  if (!message) return
  try {
    const result = dispatchFeishuMessage({ ...context, message })
    if (result?.previous) await closeCard(context, message, result.previous)
  } catch (error) {
    await notify(context, message, error)
  }
}

const notify = (
  { transport, binding }: InboxContext,
  message: FeishuMessage,
  error: unknown,
): Promise<void> | undefined =>
  transport.reply?.({
    messageId: message.messageId,
    inThread: message.threadId !== null || !message.direct,
    text:
      error instanceof DispatchNotice
        ? error.message
        : publicError(error).message,
    uuid: stableUuid(`${binding.appId}:${message.messageId}:notice`),
  })

/** 新一轮另发卡片，上一轮的卡片更新到最终状态后不再变化。 */
const closeCard = async (
  { store, transport }: InboxContext,
  message: FeishuMessage,
  previous: { messageId: string; runId: string },
): Promise<void> => {
  const route = new ProjectFeishuStore(store)
    .routes()
    .find((item) => item.chatId === message.chatId)

  if (!route) return
  const run = store.get('runs', previous.runId, runSchema)
  await transport.update({
    messageId: previous.messageId,
    content: conversationCard({
      store,
      taskId: run.taskId,
      runId: run.id,
      binding: { id: route.scope, version: route.version },
    }),
  })
}
