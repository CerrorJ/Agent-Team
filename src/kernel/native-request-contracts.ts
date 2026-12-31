import { z } from 'zod'

/** UUID 只对应一条活连接的一次请求。客户端不能提交或改写工具参数。 */
export const nativeRequestSchema = z
  .object({
    id: z.string().uuid(),
    runId: z.string().uuid(),
    segmentId: z.string().uuid(),
    tool: z.string().min(1).max(128),
    detail: z.string().min(1).max(8192),
    expiresAt: z.string().datetime(),
  })
  .strict()

export const nativeResolveSchema = z
  .object({
    type: z.literal('run.native.resolve'),
    runId: z.string().uuid(),
    requestId: z.string().uuid(),
    decision: z.enum(['allow-once', 'deny']),
  })
  .strict()

export type NativeRequest = z.infer<typeof nativeRequestSchema>
export type NativeResolve = z.infer<typeof nativeResolveSchema>
