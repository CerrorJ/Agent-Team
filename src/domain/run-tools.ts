import { z } from 'zod'

export const SCHEDULE_TOOL = 'schedule_manage' as const
export const SPEC_TOOL = 'request_spec_approval' as const

/**
 * 一次执行除人工请求和派活外还能使用的应用工具。建立 Run 时固定下来，
 * 之后修改角色技能不影响已排队或正在续接的执行。
 */
export const runToolSchema = z.enum([SCHEDULE_TOOL, SPEC_TOOL])

export type RunTool = z.infer<typeof runToolSchema>

/** Claude 以结构化结果提交的应用请求；内核按领域契约校验 input，不在适配器里放行。 */
export interface AppRequest {
  tool: RunTool
  input: unknown
}

/** 可以交回模型自行修正的问题；文案直接进入续接提示，不含本机绝对路径。 */
export class RequestProblem extends Error {}
