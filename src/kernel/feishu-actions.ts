import { stableUuid } from './stable-uuid.js'
import { z } from 'zod'
import {
  businessCommandSchema,
  type BusinessCommand,
} from './business-contracts.js'
import type { FeishuBinding } from './feishu-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import type { WorkspaceService } from './workspace-service.js'
import { HumanStore } from './human-store.js'
import { assertFeishuActionRoute } from './feishu-action-route.js'

const actionSchema = z
  .object({
    bindingVersion: z.number().int().positive(),
    bindingId: z.string().uuid().optional(),
    requestId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
    expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
    decision: z.enum(['approved', 'rejected', 'answered']),
  })
  .strict()

// SDK 长连接经过认证后将 header 与 event 展平；仍逐项校验应用、租户、所有者和会话。
export const callbackIdentitySchema = z.object({
  event_id: z.string().min(1).max(200),
  app_id: z.string(),
  tenant_key: z.string(),
  operator: z.object({ open_id: z.string(), tenant_key: z.string() }),
  context: z.object({
    open_chat_id: z.string(),
    open_message_id: z.string().max(200).optional(),
  }),
})

const callbackSchema = callbackIdentitySchema.extend({
  action: z.object({
    value: actionSchema,
    form_value: z.record(z.string(), z.unknown()).default({}),
  }),
})

export const assertCallbackIdentity = (
  binding: FeishuBinding,
  event: z.infer<typeof callbackIdentitySchema>,
): void => {
  if (
    !binding.enabled ||
    event.app_id !== binding.appId ||
    event.tenant_key !== binding.tenantKey ||
    event.operator.tenant_key !== binding.tenantKey ||
    event.operator.open_id !== binding.ownerOpenId ||
    event.context.open_chat_id !== binding.chatId
  )
    throw new Error('FEISHU_IDENTITY_MISMATCH')
}

export const applyFeishuAction = (options: {
  binding: FeishuBinding
  raw: unknown
  store: WorkspaceStore
  service: WorkspaceService
}): void => {
  const event = callbackSchema.parse(options.raw)
  const { binding } = options
  assertCallbackIdentity(binding, event)
  if (event.action.value.bindingVersion !== binding.version)
    throw new Error('FEISHU_IDENTITY_MISMATCH')
  assertFeishuActionRoute({
    store: options.store,
    binding,
    requestId: event.action.value.requestId,
    bindingId: event.action.value.bindingId,
    messageId: event.context.open_message_id,
  })
  const command = decisionCommand(options.store, event.action)
  // 同一平台事件必须产生同一命令键；状态与回执在共享事务提交，重投不会再次续接。
  options.service.command(
    {
      key: callbackKey(binding, event.event_id, event.action.value.bindingId),
      command,
    },
    {
      channel: 'feishu',
      identity: 'local-owner',
    },
  )
}

const decisionCommand = (
  store: WorkspaceStore,
  action: z.infer<typeof callbackSchema>['action'],
): BusinessCommand => {
  const request = new HumanStore(store).get(action.value.requestId)

  const {
    bindingVersion: _binding,
    bindingId: _id,
    decision,
    ...fields
  } = action.value

  const response =
    decision === 'answered'
      ? {
          decision,
          answers:
            request.payload.kind === 'clarification'
              ? request.payload.request.questions.map((question) => ({
                  questionId: question.id,
                  answer: z
                    .string()
                    .trim()
                    .min(1)
                    .max(1000)
                    .parse(action.form_value[`answer_${question.id}`]),
                }))
              : [],
        }
      : decision === 'rejected'
        ? {
            decision,
            reason: z
              .string()
              .trim()
              .min(1)
              .max(1000)
              .parse(action.form_value.reason),
          }
        : { decision }

  return businessCommandSchema.parse({
    type: 'human.resolve',
    ...fields,
    response,
  })
}

export const callbackKey = (
  binding: FeishuBinding,
  eventId: string,
  bindingId?: string,
): string =>
  stableUuid(
    `${binding.appId}:${binding.version}:${bindingId ? `${bindingId}:` : ''}${eventId}`,
  )
