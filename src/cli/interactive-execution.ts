import { runInteractive } from './interactive-runner.js'
import { WorkNotStartedError, type InteractivePlan } from './interactive.js'
import { totalTimeoutMs } from './provider-attempts.js'
import { runCli, type RunCliOptions } from './runner.js'
import type { CliAdapter, CliRunResult } from './types.js'

/** 已实现双向执行、可以由宿主打开的 CLI。 */
export const interactiveClis = ['codex'] as const

export type InteractiveCli = (typeof interactiveClis)[number]

/** 解析以逗号分隔的开关值；写错名称必须报错，不能悄悄忽略。 */
export const parseInteractiveClis = (value: string): InteractiveCli[] => {
  const names = value.split(',').map((name) => name.trim())
  const known = interactiveClis.filter((cli) => names.includes(cli))
  if (known.length !== names.length) throw new Error('存在不支持双向执行的 CLI')
  return known
}

/** 开关已打开且该角色支持时返回启动计划；否则使用一次性执行。 */
export const interactivePlanFor = (
  enabled: readonly InteractiveCli[],
  adapter: CliAdapter,
): InteractivePlan | undefined =>
  enabled.some((cli) => cli === adapter.id)
    ? adapter.interactivePlan?.()
    : undefined

/** 按开关选择执行方式；默认全部使用一次性执行。桌面内核与飞书服务共用。 */
export const createCliExecution =
  (enabled: readonly InteractiveCli[] = []) =>
  async (options: RunCliOptions): Promise<CliRunResult> => {
    const plan = interactivePlanFor(enabled, options.adapter)
    if (!plan) return runOnce(options)
    const deadline = Date.now() + totalTimeoutMs(options)
    try {
      return await runInteractive(options, plan)
    } catch (error) {
      if (!(error instanceof WorkNotStartedError)) throw error
      return fallBack(options, error, deadline)
    }
  }

const runOnce = (options: RunCliOptions): Promise<CliRunResult> => {
  options.onLiveInput?.('unsupported')
  return runCli(options)
}

/**
 * 只有确认模型没有收到任何内容时才会到这里；其余失败照常上报，避免同一任务执行两次。
 * 沿用原来的总时限，并续接同一会话。
 */
const fallBack = (
  options: RunCliOptions,
  { reason, sessionId }: WorkNotStartedError,
  deadline: number,
): Promise<CliRunResult> => {
  options.onEvent?.({ type: 'fallback', reason })
  return runOnce({
    ...options,
    ...(sessionId ? { sessionId } : {}),
    timeoutMs: Math.max(1, deadline - Date.now()),
  })
}
