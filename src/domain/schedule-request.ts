import { z } from 'zod'
import { ScheduleRuleSchema } from './schedule-rule.js'

const id = z.string().trim().min(1).max(64)
const target = z.string().trim().min(1).max(200)
const title = z.string().trim().min(1).max(200)
const prompt = z.string().trim().min(1).max(2_000)

/** 模型常按当地时间写时刻；允许带时区偏移，校验后统一换成 UTC。 */
const ruleInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('once'),
    runAt: z.iso
      .datetime({ offset: true })
      .describe('带时区的 ISO 时间，例如 2027-01-05T09:00:00+08:00'),
  }),
  ...ScheduleRuleSchema.options.slice(1),
])

const ruleSchema = ruleInputSchema.transform((rule) =>
  rule.kind === 'once'
    ? { kind: rule.kind, runAt: new Date(rule.runAt).toISOString() }
    : rule,
)

const additionFields = { target: target.optional(), title: title.optional() }

const additionSchema = z.object({
  ...additionFields,
  prompt,
  rule: ruleSchema,
})

/** 与 Agent-Team 的 schedule_manage 动作一致；桌面用角色或团队名称指明执行者。 */
export const scheduleRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('add'), ...additionSchema.shape }),
  z.object({
    action: z.literal('addMany'),
    schedules: z.array(additionSchema).min(1).max(20),
  }),
  z.object({
    action: z.literal('update'),
    id,
    ...additionFields,
    prompt: prompt.optional(),
    rule: ruleSchema.optional(),
  }),
  z.object({ action: z.literal('remove'), id }),
  z.object({
    action: z.literal('removeMany'),
    ids: z.array(id).min(1).max(100),
  }),
  // 删除全部必须显式确认，防止一句误操作清空计划。
  z.object({ action: z.literal('removeAll'), confirm: z.literal(true) }),
  z.object({ action: z.literal('run'), id }),
  z.object({ action: z.literal('pause'), id }),
  z.object({ action: z.literal('resume'), id }),
  z.object({ action: z.literal('logs'), id: id.optional() }),
])

export type ScheduleRequest = z.infer<typeof scheduleRequestSchema>
export type ScheduleAddition = z.infer<typeof additionSchema>

const additionInputSchema = z.object({
  target: target
    .optional()
    .describe(
      '负责执行的角色或团队，填名称或标识；不填则由当前对话的执行者负责',
    ),
  title: title.optional().describe('便于辨认的简短名称'),
  prompt: prompt.describe('到点后执行的完整要求，写全必要背景'),
  rule: ruleInputSchema.describe(
    '执行时间：once 一次性（runAt）；interval 固定间隔（everyMs 毫秒，60000 到 86400000）；cron 五段表达式（expression 与 timezone）',
  ),
})

/** 工具协议只能识别顶层对象，因此对模型暴露扁平字段；真正的校验仍按动作进行。 */
export const scheduleToolInputSchema = z.object({
  action: z
    .enum([
      'list',
      'add',
      'addMany',
      'update',
      'remove',
      'removeMany',
      'removeAll',
      'run',
      'pause',
      'resume',
      'logs',
    ])
    .describe(
      'list 列出；add 创建一个；addMany 批量创建；update 编辑；remove 删除；removeMany 批量删除；removeAll 删除全部；run 立即执行；pause 暂停；resume 恢复；logs 查看运行记录',
    ),
  id: id
    .optional()
    .describe('定时任务 ID，用于 update、remove、run、pause、resume、logs'),
  ...additionInputSchema.partial().shape,
  schedules: z
    .array(additionInputSchema)
    .min(1)
    .max(20)
    .optional()
    .describe('用于 addMany'),
  ids: z.array(id).min(1).max(100).optional().describe('用于 removeMany'),
  confirm: z.boolean().optional().describe('用于 removeAll，必须为 true'),
})

export const scheduleToolDescription = [
  '管理当前项目的定时任务。只在用户要求时创建、修改或删除。',
  'list 列出全部计划；add 创建一个；addMany 批量创建；update 编辑一个；remove 删除一个；removeMany 按 ids 批量删除；removeAll 删除全部（必须 confirm=true）；run 立即执行；pause 暂停；resume 恢复；logs 查看运行记录。',
  '批量删除和删除全部影响较大，先用 list 核对 ID。',
  '提交后立即结束本轮，系统会把结果交回同一会话，再据此答复用户。',
].join('')

/** 去掉模型留空的可选字段后按动作校验；不合规时返回可以交回模型的原因。 */
export const parseScheduleRequest = (
  input: unknown,
): { request: ScheduleRequest } | { problem: string } => {
  const cleaned =
    typeof input === 'object' && input !== null
      ? Object.fromEntries(
          Object.entries(input).filter(([, value]) => value !== ''),
        )
      : input

  const parsed = scheduleRequestSchema.safeParse(cleaned)
  if (parsed.success) return { request: parsed.data }
  return {
    problem: parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '参数'}：${issue.message}`)
      .join('；'),
  }
}
