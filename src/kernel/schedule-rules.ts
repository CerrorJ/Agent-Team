import { Cron } from 'croner'
import type { ScheduleRule } from '../domain/schedule-rule.js'

/** 只接受五段表达式：带秒的写法会绕过一分钟的最小间隔。 */
const cronNext = (
  rule: Extract<ScheduleRule, { kind: 'cron' }>,
  now: Date,
): Date | null => {
  if (rule.expression.split(/\s+/).length !== 5)
    throw new Error('SCHEDULE_RULE_INVALID')
  try {
    return new Cron(rule.expression, { timezone: rule.timezone }).nextRun(now)
  } catch {
    throw new Error('SCHEDULE_RULE_INVALID')
  }
}

/** 下一次触发时间；一次性任务已过时间、或表达式再无触发点时返回 null。 */
export const nextOccurrence = (
  rule: ScheduleRule,
  now: Date,
): string | null => {
  switch (rule.kind) {
    case 'once':
      return Date.parse(rule.runAt) > now.getTime()
        ? new Date(rule.runAt).toISOString()
        : null
    case 'interval':
      return new Date(now.getTime() + rule.everyMs).toISOString()
    case 'cron':
      return cronNext(rule, now)?.toISOString() ?? null
  }
}

/** 保存和恢复时要求规则确实还会触发，避免留下永远不执行的计划。 */
export const requireOccurrence = (rule: ScheduleRule, now: Date): string => {
  const next = nextOccurrence(rule, now)
  if (next) return next
  throw new Error(
    rule.kind === 'once' ? 'SCHEDULE_TIME_PAST' : 'SCHEDULE_RULE_INVALID',
  )
}
