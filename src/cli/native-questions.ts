import { z } from 'zod'

const text = z.string().min(1).max(2000)

const option = z.object({
  label: z.string().min(1).max(240),
  description: z.string().max(1024).default(''),
})

const input = z.object({
  header: z.string().max(160).default(''),
  question: text,
  options: z.array(option).max(12).nullish(),
  isSecret: z.literal(false).optional(),
})

const codex = input.extend({
  id: z.string().min(1).max(128),
  isOther: z.boolean().default(false),
})

const claude = input.extend({ multiSelect: z.boolean().default(false) })

export const questionsSchema = z
  .array(
    z
      .object({
        header: z.string().max(160),
        question: text,
        options: z.array(option.strict()).max(12),
        multiple: z.boolean(),
        free: z.boolean(),
      })
      .strict(),
  )
  .min(1)
  .max(8)
export type NativeQuestions = z.infer<typeof questionsSchema>
export type AskQuestions = (
  questions: NativeQuestions,
  signal: AbortSignal,
) => Promise<string[][] | null>

const unique = (items: string[]) => new Set(items).size === items.length

const acceptable = (q: NativeQuestions[number]) =>
  unique(q.options.map((o) => o.label)) && (q.free || q.options.length > 0)

const valid = (items: NativeQuestions) =>
  JSON.stringify(items).length <= 16384 && items.every(acceptable)

export const codexForm = (value: unknown) => {
  const parsed = z.array(codex).min(1).max(8).safeParse(value)
  if (!parsed.success) return
  const ids = parsed.data.map((q) => q.id)

  const questions = parsed.data.map(
    ({ header, question, options, isOther }) => ({
      header,
      question,
      options: options ?? [],
      multiple: false,
      free: isOther || !options?.length,
    }),
  )

  if (unique(ids) && valid(questions)) return { ids, questions }
}

// AskUserQuestion 只回填原问题，不能将自由输入用作其他工具的参数或权限。
export const claudeForm = (value: unknown) => {
  const parsed = z
    .object({ questions: z.array(claude).min(1).max(4) })
    .safeParse(value)

  if (!parsed.success) return
  const ids = parsed.data.questions.map((q) => q.question)

  const questions = parsed.data.questions.map(
    ({ header, question, options, multiSelect }) => ({
      header,
      question,
      options: options ?? [],
      multiple: multiSelect,
      free: true,
    }),
  )

  if (unique(ids) && valid(questions)) return { ids, questions }
}

export const validAnswers = (
  questions: NativeQuestions,
  answers: string[][],
) => {
  if (questions.length !== answers.length) return false
  return questions.every((question, i) => validChoice(question, answers[i]!))
}

const validChoice = (question: NativeQuestions[number], values: string[]) => {
  if (
    !values.length ||
    !unique(values) ||
    (!question.multiple && values.length !== 1)
  )
    return false

  const other = values.filter(
    (value) => !question.options.some((o) => o.label === value),
  )

  return (
    other.length === 0 ||
    (question.free && other.length === 1 && !!other[0]!.trim())
  )
}
