import { z } from 'zod'

/**
 * 主理人把一件事交给团队成员的请求。一次只派一位，成员结束后结果自动交回主理人，
 * 与 Agent-Team 的 dispatch_task 一致；不接受命令、路径或权限参数。
 */
export const teamDispatchSchema = z
  .object({
    target: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .describe('团队名单中的成员标识，不能是自己'),
    objective: z.string().trim().min(1).max(200).describe('这次交接要达成什么'),
    instruction: z
      .string()
      .trim()
      .min(1)
      .max(8_000)
      .describe('具体要求，成员看不到你与用户的对话，请写全必要背景'),
    expectedOutput: z
      .string()
      .trim()
      .min(1)
      .max(1_000)
      .optional()
      .describe('希望成员交回什么'),
    review: z
      .boolean()
      .optional()
      .describe('仅当这次是请成员复核已完成的工作时填 true'),
  })
  .strict()

export type TeamDispatch = z.infer<typeof teamDispatchSchema>

export const DISPATCH_TOOL = 'dispatch_task'
