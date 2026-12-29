import { executeWithLiveInput } from '../cli/interactive-execution.js'
import type { RunCliOptions } from '../cli/runner.js'
import type { CliAdapter } from '../cli/types.js'
import { RunLiveInput } from '../core/run-live-input.js'
import type { ActiveRun } from '../core/task-abort.js'

/** 支持双向执行的引擎才给出补充入口，其余保持“等任务结束”的提示。 */
export const createLiveInput = (adapter: CliAdapter): RunLiveInput =>
  new RunLiveInput(adapter.interactivePlan?.() ? 'waiting' : 'unsupported')

/** 应用层工具（定时任务等）据此知道结果发回哪个群、归谁所有。 */
export const taskContextEnv = (
  chatId: string,
  ownerOpenId: string,
): Record<string, string> => ({
  AGENT_TEAM_CHAT_ID: chatId,
  AGENT_TEAM_OWNER_OPEN_ID: ownerOpenId,
})

/** Codex 会话绑定创建时的模型服务；角色换成另一个服务后，它明确拒绝续接。 */
const providerChanged =
  /Cannot change this thread's model provider|modelProviderNotConfigured/

const explainFailure = (error: unknown): never => {
  if (error instanceof Error && providerChanged.test(error.message))
    throw new Error(
      '这个话题的 Codex 会话属于原来的模型服务，更换服务后不能继续。请先发送 /new，再重新发送任务。',
      { cause: error },
    )
  throw error
}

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
  return executeWithLiveInput({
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
  }).catch(explainFailure)
}
