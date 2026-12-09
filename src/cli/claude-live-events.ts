import type { AccountUsageWindow, CliEvent } from './types.js'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

type LiveMessage = {
  type?: unknown
  event?: unknown
  parent_tool_use_id?: unknown
  rate_limit_info?: unknown
}

export const claudeLiveEvents = (message: LiveMessage): CliEvent[] => {
  if (message.type === 'rate_limit_event') {
    const windows = claudeUsageWindows(message.rate_limit_info)
    return windows.length ? [{ type: 'account_usage', windows }] : []
  }
  if (message.parent_tool_use_id != null || !isRecord(message.event)) return []
  const event = message.event
  if (event.type === 'message_start')
    return [{ type: 'assistant_preview', mode: 'boundary', text: '' }]
  if (event.type !== 'content_block_delta' || !isRecord(event.delta)) return []
  if (event.delta.type !== 'text_delta' || typeof event.delta.text !== 'string')
    return []
  return [{ type: 'assistant_preview', mode: 'append', text: event.delta.text }]
}

export const claudeUsageWindows = (value: unknown): AccountUsageWindow[] => {
  if (!isRecord(value)) return []
  const windows = isRecord(value.unifiedWindows) ? value.unifiedWindows : {}
  return [
    ...readWindow(windows.five_hour ?? fallbackWindow(value, 'five_hour'), 300),
    ...readWindow(
      windows.seven_day ?? fallbackWindow(value, 'seven_day'),
      10_080,
    ),
  ]
}

const fallbackWindow = (value: Record<string, unknown>, kind: string) =>
  value.rateLimitType === kind ? value : undefined

const readWindow = (value: unknown, minutes: number): AccountUsageWindow[] => {
  if (!isRecord(value)) return []
  const { utilization, resetsAt } = value
  if (
    typeof utilization !== 'number' ||
    !Number.isFinite(utilization) ||
    utilization < 0 ||
    utilization > 1
  )
    return []
  return [
    {
      minutes,
      usedPercent: utilization * 100,
      ...(typeof resetsAt === 'number' &&
      Number.isSafeInteger(resetsAt) &&
      resetsAt > 0 &&
      resetsAt <= 253_402_300_799
        ? { resetsAt }
        : {}),
    },
  ]
}
