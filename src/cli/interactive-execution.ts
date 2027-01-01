import { runInteractive } from './interactive-runner.js'
import { WorkNotStartedError } from './interactive.js'
import { totalTimeoutMs } from './provider-attempts.js'
import { runCli, type RunCliOptions } from './runner.js'
import type { CliRunResult } from './types.js'

/**
 * 支持双向执行的角色直接使用双向执行，其余使用一次性执行；没能开始时改用一次性执行。
 * 桌面内核与飞书服务共用。
 */
export const executeWithLiveInput = async (
  options: RunCliOptions,
): Promise<CliRunResult> => {
  const plan = options.adapter.interactivePlan?.()
  if (!plan && options.approve) throw new Error('CAPABILITY_UNSUPPORTED')
  if (!plan) return runOnce(options)
  const deadline = Date.now() + totalTimeoutMs(options)
  try {
    return await runInteractive(options, plan)
  } catch (error) {
    if (!(error instanceof WorkNotStartedError)) throw error
    if (options.approve) throw new Error('CAPABILITY_UNSUPPORTED')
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
