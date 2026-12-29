import { runInteractive } from '../cli/interactive-runner.js'
import { WorkNotStartedError } from '../cli/interactive.js'
import { totalTimeoutMs } from '../cli/provider-attempts.js'
import { runCli, type RunCliOptions } from '../cli/runner.js'
import type { CliRunResult } from '../cli/types.js'
import type { CliExecutionPort } from './run-execution.js'

/** 已实现双向执行、可以由宿主打开的 CLI。 */
export const interactiveClis = ['codex'] as const

export type InteractiveCli = (typeof interactiveClis)[number]

export interface ExecutionOptions {
  /** 宿主可替换整个执行端口；桌面生产路径使用默认实现。 */
  execute?: CliExecutionPort
  /** 可写角色改用双向执行的 CLI；缺省全部使用一次性执行。 */
  interactiveClis?: readonly InteractiveCli[]
}

/** 宿主没有替换执行端口时，按开关选择执行方式；默认全部使用一次性执行。 */
export const executionPort = (options: ExecutionOptions): CliExecutionPort =>
  options.execute ?? createCliExecution(options.interactiveClis)

export const createCliExecution =
  (enabled: readonly InteractiveCli[] = []): CliExecutionPort =>
  async (options) => {
    const plan = enabled.some((cli) => cli === options.adapter.id)
      ? options.adapter.interactivePlan?.()
      : undefined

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
