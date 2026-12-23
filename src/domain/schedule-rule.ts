import { z } from 'zod'

/** 飞书服务与桌面内核共用的调度规则；保持纯数据定义，协议包会在浏览器环境使用它。 */
export const ScheduleRuleSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('once'),
    runAt: z.iso.datetime(),
  }),
  z.object({
    kind: z.literal('interval'),
    everyMs: z
      .number()
      .int()
      .min(60_000)
      .max(24 * 60 * 60 * 1000),
  }),
  z.object({
    kind: z.literal('cron'),
    expression: z.string().trim().min(1).max(100),
    timezone: z.string().trim().min(1).default('Asia/Shanghai'),
  }),
])

export type ScheduleRule = z.infer<typeof ScheduleRuleSchema>
