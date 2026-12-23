import type { CliRunResult, CliToolCall } from '../cli/types.js'
import type { RunTool } from '../domain/run-tools.js'
import { assertExecutionTransition } from '../domain/run-state.js'
import type { Run } from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 单次执行内由系统即时处理的应用请求上限，避免模型反复提交而不收束。 */
const toolRoundLimit = 20

export interface SegmentSession {
  segmentId: string
  sessionId: string
}

/** 续接只认 CLI 报告过的会话；没有可靠会话时不能把结果交回去。 */
export const segmentSession = (
  store: WorkspaceStore,
  run: Run,
  result: CliRunResult,
): SegmentSession => {
  const segment = store.database
    .prepare(
      'SELECT id,session_id FROM execution_segments WHERE run_id=? ORDER BY rowid DESC LIMIT 1',
    )
    .get(run.id)

  const sessionId = result.sessionId ?? segment?.session_id
  if (!segment || typeof sessionId !== 'string' || !sessionId)
    throw new Error('HUMAN_SESSION_REQUIRED')
  return { segmentId: String(segment.id), sessionId }
}

/** 由调用方提供事务。 */
export const endSegmentWith = (
  store: WorkspaceStore,
  session: SegmentSession,
): void => {
  store.database
    .prepare(
      "UPDATE execution_segments SET ended_at=?,status='ended',session_id=? WHERE id=?",
    )
    .run(new Date().toISOString(), session.sessionId, session.segmentId)
}

/** 本次执行有权使用该工具时，返回模型提交的参数。 */
export const requestedTool = (
  run: Run,
  result: CliRunResult,
  tool: RunTool,
): { input: unknown } | undefined => {
  if (run.status === 'stopping' || !run.appTools?.includes(tool))
    return undefined
  if (result.appRequest?.tool === tool) return result.appRequest
  return lastCall(result.toolCalls, tool)
}

/** CLI 可能修正后重交，只认最后一份。 */
export const lastCall = (
  calls: CliToolCall[] | undefined,
  tool: RunTool,
): CliToolCall | undefined =>
  calls
    ?.filter((call) => call.toolName.replace(/^mcp__agent_team__/, '') === tool)
    .at(-1)

/** 系统处理完应用请求：把结果作为下一段提示，回到同一会话继续；由调用方提供事务。 */
export const continueRun = (input: {
  store: WorkspaceStore
  run: Run
  session: SegmentSession
  prompt: string
  changes?: Partial<Run>
}): void => {
  const { store, run, session, prompt } = input
  const toolRounds = (run.toolRounds ?? 0) + 1
  if (toolRounds > toolRoundLimit) throw new Error('TOOL_ROUND_LIMIT')
  assertExecutionTransition(run.status, 'queued')
  endSegmentWith(store, session)
  store.updateRun({
    ...run,
    ...input.changes,
    version: run.version + 1,
    status: 'queued',
    processState: 'not_started',
    toolRounds,
    continuation: { requestId: run.id, sessionId: session.sessionId, prompt },
  })
}
