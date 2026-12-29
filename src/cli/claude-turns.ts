import type { CliEvent, CliRunStats } from './types.js'

type ResultEvent = Extract<CliEvent, { type: 'result' }>

/** 这些统计按轮给出，同一段里有多轮时要相加；其余字段取最后一轮。 */
const summed = [
  'durationMs',
  'turns',
  'totalTokens',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
] as const satisfies readonly (keyof CliRunStats)[]

const addStats = (before: CliRunStats, latest: CliRunStats): CliRunStats => {
  const total = { ...before, ...latest }
  for (const key of summed) {
    const value = (before[key] ?? 0) + (latest[key] ?? 0)
    if (value) total[key] = value
  }
  return total
}

/** 提出了需要所有者或系统处理的请求，模型不能再继续。 */
export const isRequest = (event: CliEvent): boolean =>
  event.type === 'result' &&
  Boolean(event.humanRequest ?? event.teamDispatch ?? event.appRequest)

/**
 * 归并同一段里的多轮结果。插话若在最后回答生成时才到，Claude 会另起一轮单独回答，
 * 只留最后一个会丢掉前面的正文，因此接在一起；后台任务唤起的一轮仍以最后一个为准，
 * 与一次性执行相同。
 */
export class ClaudeTurns {
  private answer = ''
  private stats: CliRunStats | undefined

  merge(event: ResultEvent, followsSupplement: boolean): ResultEvent {
    const joined = followsSupplement && !isRequest(event) && this.answer
    this.answer = [joined, event.answer].filter(Boolean).join('\n\n')
    if (event.stats)
      this.stats = this.stats
        ? addStats(this.stats, event.stats)
        : { ...event.stats }
    return {
      ...event,
      answer: this.answer,
      ...(this.stats ? { stats: this.stats } : {}),
    }
  }
}
