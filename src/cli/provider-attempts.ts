import { setTimeout as delay } from 'node:timers/promises'
import {
  getProviderErrorPolicy,
  providerFailureLabel,
  type ProviderFailure,
} from '../core/provider-error.js'
import { sessionLimitTracker } from '../core/session-limit-tracker.js'
import { envTimeoutMs } from './timeout.js'
import type { RunCliOptions } from './runner.js'
import type { CliRunResult } from './types.js'

export const DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000

export class ProviderCliError extends Error {
  constructor(
    readonly failure: ProviderFailure,
    readonly sessionId?: string,
    readonly performedWork = false,
  ) {
    super(failure.message)
    this.name = 'ProviderCliError'
  }
}

export const totalTimeoutMs = (options: RunCliOptions): number =>
  options.timeoutMs ?? envTimeoutMs(options.adapter) ?? DEFAULT_TIMEOUT_MS

const assertAvailable = (options: RunCliOptions): void => {
  const { failure } = sessionLimitTracker.getLimitInfo(
    options.adapter.id,
    options.env,
  )

  if (failure) throw new ProviderCliError(failure, options.sessionId)
}

/** 本次失败还能自动重试时返回等待时长；已执行工具或产生结果的轮次不重试。 */
const retryDelay = (
  error: ProviderCliError,
  attempt: number,
  deadline: number,
): number | undefined => {
  const policy = getProviderErrorPolicy()

  const wait = error.failure.retryAfterMs ?? policy.baseDelayMs * 2 ** attempt

  return !error.performedWork &&
    error.failure.retryable &&
    attempt < policy.maxRetries &&
    wait <= policy.maxRetryDelayMs &&
    Date.now() + wait < deadline
    ? wait
    : undefined
}

const remainingMs = (options: RunCliOptions, deadline: number): number => {
  const remaining = deadline - Date.now()
  if (remaining > 0) return remaining
  throw new Error(`${options.adapter.displayName} 执行超时`)
}

/** 可以重试时通知并等待；否则记入冷却并把原错误交给上层。 */
const waitForRetry = async (input: {
  options: RunCliOptions
  error: ProviderCliError
  attempt: number
  deadline: number
}): Promise<void> => {
  const { options, error, attempt } = input
  const delayMs = retryDelay(error, attempt, input.deadline)
  if (delayMs === undefined) {
    sessionLimitTracker.markFailure(
      options.adapter.id,
      options.env,
      error.failure,
    )
    throw error
  }
  options.onEvent?.({
    type: 'retry',
    attempt: attempt + 1,
    delayMs,
    reason: providerFailureLabel(error.failure.type),
  })
  await delay(delayMs, undefined, { signal: options.signal })
}

/** 一次性与双向执行共用分类、重试与冷却；once 只负责启动并收尾一个进程。 */
export const runWithProviderRetry = async (
  options: RunCliOptions,
  once: (options: RunCliOptions) => Promise<CliRunResult>,
): Promise<CliRunResult> => {
  options.signal?.throwIfAborted()
  assertAvailable(options)
  const deadline = Date.now() + totalTimeoutMs(options)

  let sessionId = options.sessionId
  for (let attempt = 0; ; attempt += 1) {
    options.signal?.throwIfAborted()
    try {
      return await once({
        ...options,
        ...(sessionId ? { sessionId } : {}),
        timeoutMs: remainingMs(options, deadline),
      })
    } catch (error) {
      if (!(error instanceof ProviderCliError) || options.signal?.aborted)
        throw error
      sessionId = error.sessionId ?? sessionId

      await waitForRetry({ options, error, attempt, deadline })
    }
  }
}
