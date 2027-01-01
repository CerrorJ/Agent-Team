import { z } from 'zod'
import { submittedPayloadSchema } from '../domain/human-request.js'
import { SCHEDULE_TOOL, SPEC_TOOL, type RunTool } from '../domain/run-tools.js'
import { scheduleToolInputSchema } from '../domain/schedule-request.js'
import { specRequestSchema } from '../domain/spec-request.js'
import { teamDispatchSchema } from '../domain/team-dispatch.js'
import type { CliEvent } from './types.js'
import { claudeJsonSchema } from './claude-json-schema.js'

/** 本次执行可以提交的请求；未开放的种类按无效结果处理。 */
export interface StructuredOutputOptions {
  teamDispatch?: boolean | undefined
  requestTools?: readonly RunTool[] | undefined
}

const resultOutcome = z
  .object({
    kind: z.literal('result'),
    answer: z.string().min(1).max(200_000),
  })
  .strict()

const incompleteOutcome = resultOutcome.extend({
  kind: z.literal('incomplete'),
})

const dispatchOutcome = z
  .object({ kind: z.literal('dispatch'), request: teamDispatchSchema })
  .strict()

const scheduleOutcome = z
  .object({ kind: z.literal('schedule'), request: scheduleToolInputSchema })
  .strict()

const specOutcome = z
  .object({ kind: z.literal('spec'), request: specRequestSchema })
  .strict()

const description =
  '正常完成输出 kind=result 和简短 answer；任务尚未完成时用 kind=incomplete 和说明；需要所有者澄清、确认方案或单次操作时，输出对应 clarification/plan/operation 请求并停止工作，不得自答或先执行待批准操作。'

const envelopeSchema = ({
  teamDispatch,
  requestTools = [],
}: StructuredOutputOptions) =>
  z
    .object({
      outcome: z
        .discriminatedUnion('kind', [
          resultOutcome,
          incompleteOutcome,
          ...submittedPayloadSchema.options,
          ...(teamDispatch ? [dispatchOutcome] : []),
          ...(requestTools.includes(SCHEDULE_TOOL) ? [scheduleOutcome] : []),
          ...(requestTools.includes(SPEC_TOOL) ? [specOutcome] : []),
        ])
        .describe(
          [
            description,
            teamDispatch ? '需要团队成员参与时输出 kind=dispatch。' : '',
            requestTools.includes(SCHEDULE_TOOL)
              ? '用户要求管理定时任务时输出 kind=schedule。'
              : '',
            requestTools.includes(SPEC_TOOL)
              ? '产品方案写好后输出 kind=spec。'
              : '',
          ].join(''),
        ),
    })
    .strict()

export const humanOutputJsonSchema = (
  options: StructuredOutputOptions = {},
): string =>
  // CLI 需要根对象和 draft-7；领域联合放在 outcome 中，完整约束留在返回边界。
  JSON.stringify(
    claudeJsonSchema(
      z.toJSONSchema(envelopeSchema(options), { target: 'draft-7' }),
    ),
  )

/** Claude 安全模式保留；原生结构化请求自然结束，不伪装为曾调用 MCP 工具。 */
export const parseStructuredHumanOutput = (
  value: unknown,
  options: StructuredOutputOptions = {},
): CliEvent => {
  const parsed = envelopeSchema(options).safeParse(value)
  if (!parsed.success)
    return { type: 'error', message: 'CLI_STRUCTURED_OUTPUT_INVALID' }
  const outcome = parsed.data.outcome
  switch (outcome.kind) {
    case 'result':
      return { type: 'result', answer: outcome.answer }
    case 'incomplete':
      return {
        type: 'result',
        answer: outcome.answer,
        incomplete: 'RUN_TASK_INCOMPLETE',
      }
    case 'dispatch':
      return {
        type: 'result',
        answer: '等待团队成员交回结果',
        teamDispatch: outcome.request,
      }
    case 'schedule':
      return appRequest(SCHEDULE_TOOL, outcome.request)
    case 'spec':
      return appRequest(SPEC_TOOL, outcome.request)
    default:
      return {
        type: 'result',
        answer: '等待所有者处理本次请求',
        humanRequest: outcome,
      }
  }
}

const appRequest = (tool: RunTool, input: unknown): CliEvent => ({
  type: 'result',
  answer: '等待系统处理本次请求',
  appRequest: { tool, input },
})
