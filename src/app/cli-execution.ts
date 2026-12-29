import {
  createCliExecution,
  interactivePlanFor,
  parseInteractiveClis,
  type InteractiveCli,
} from '../cli/interactive-execution.js'
import type { RunCliOptions } from '../cli/runner.js'
import type { CliAdapter } from '../cli/types.js'
import { RunLiveInput } from '../core/run-live-input.js'
import type { ActiveRun } from '../core/task-abort.js'

/** CLI_INTERACTIVE：改用双向执行的 CLI；留空时全部使用一次性执行。 */
export const configuredInteractiveClis = (): InteractiveCli[] => {
  const value = process.env.CLI_INTERACTIVE?.trim()
  if (!value) return []
  try {
    return parseInteractiveClis(value)
  } catch (error) {
    throw new Error(
      `CLI_INTERACTIVE=${value} 无效：${(error as Error).message}`,
    )
  }
}

/** 支持双向执行的引擎才给出补充入口，其余保持“等任务结束”的提示。 */
export const createLiveInput = (adapter: CliAdapter): RunLiveInput =>
  new RunLiveInput(
    interactivePlanFor(configuredInteractiveClis(), adapter)
      ? 'waiting'
      : 'unsupported',
  )

export const executeCli = (
  adapter: CliAdapter,
  prompt: string,
  workspaceDir: string,
  sessionId: string | undefined,
  run: ActiveRun,
  stopToolNames: string[],
  onEvent: NonNullable<RunCliOptions['onEvent']>,
  env?: Record<string, string>,
) => {
  return createCliExecution(configuredInteractiveClis())({
    adapter,
    prompt,
    cwd: workspaceDir,
    sessionId,
    signal: run.controller.signal,
    stopToolNames,
    env,
    onEvent: (event) => {
      if (event.type === 'fallback')
        console.warn(
          `[CLI] ${adapter.displayName} 双向执行没有开始（${event.reason}），改用一次性执行`,
        )
      onEvent(event)
    },
    onLiveInput: (state) => run.liveInput?.change(state),
  })
}
