import { z } from 'zod'
import { runSchema } from './business-contracts.js'
import { runBinding } from './feishu-action-route.js'
import {
  assertCallbackIdentity,
  callbackIdentitySchema,
  callbackKey,
} from './feishu-actions.js'
import type { WorkspaceService } from './workspace-service.js'
import type { WorkspaceStore } from './workspace-store.js'

const stopSchema = callbackIdentitySchema.extend({
  action: z.object({
    value: z
      .object({
        action: z.literal('stop'),
        runId: z.string().uuid(),
        bindingId: z.string().uuid(),
      })
      .strict(),
  }),
})

/** 卡片上的“停止任务”；不是停止回调时返回 false，交给人工请求处理。 */
export const applyFeishuStop = (input: {
  raw: unknown
  store: WorkspaceStore
  service: WorkspaceService
}): boolean => {
  const parsed = stopSchema.safeParse(input.raw)
  if (!parsed.success) return false
  const event = parsed.data
  const { runId, bindingId } = event.action.value
  const run = input.store.get('runs', runId, runSchema)
  const binding = runBinding(input.store, run)
  if (!binding || binding.id !== bindingId)
    throw new Error('FEISHU_IDENTITY_MISMATCH')
  assertCallbackIdentity(binding, event)
  input.service.command(
    {
      key: callbackKey(binding, event.event_id, bindingId),
      command: { type: 'run.stop', runId, expectedVersion: run.version },
    },
    { channel: 'feishu', identity: 'local-owner' },
  )
  return true
}
