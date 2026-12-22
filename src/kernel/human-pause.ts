import { createHash, randomUUID } from 'node:crypto'
import type { CliRunResult, CliToolCall } from '../cli/types.js'
import { runSchema, type Run } from './business-contracts.js'
import {
  humanPayloadSchema,
  type HumanPayload,
  type HumanRequest,
} from './human-contracts.js'
import { HumanStore } from './human-store.js'
import type { WorkspaceStore } from './workspace-store.js'
import { assertExecutionTransition } from '../domain/run-state.js'

/** CLI 进程已确认结束才发布可处理请求；停止失败仍走 STATE_UNCERTAIN，不允许提前批准。 */
export const pauseForHuman = (input: {
  store: WorkspaceStore
  runId: string
  result: CliRunResult
}): boolean => {
  const payload = input.result.humanRequest ?? findHumanPayload(input.result)
  if (!payload) return false
  const { store } = input
  const run = store.get('runs', input.runId, runSchema)
  if (run.status === 'stopping') return false
  if (run.purpose === 'role_trial') throw new Error('TASK_NOT_EXECUTABLE')

  const segment = store.database
    .prepare(
      'SELECT id,session_id FROM execution_segments WHERE run_id=? ORDER BY rowid DESC LIMIT 1',
    )
    .get(run.id)

  const sessionId = input.result.sessionId ?? segment?.session_id
  if (!segment || typeof sessionId !== 'string' || !sessionId)
    throw new Error('HUMAN_SESSION_REQUIRED')
  const request = createRequest(run, String(segment.id), payload)
  store.transaction(() => {
    const status =
      payload.kind === 'clarification' ? 'waiting_input' : 'waiting_approval'

    assertExecutionTransition(run.status, status)
    store.database
      .prepare(
        "UPDATE execution_segments SET ended_at=?,status='ended',session_id=? WHERE id=?",
      )
      .run(new Date().toISOString(), sessionId, String(segment.id))
    new HumanStore(store).add(request)
    store.updateRun({
      ...run,
      version: run.version + 1,
      status,
      processState: 'confirmed_ended',
      pendingHumanRequestId: request.id,
      continuation: null,
    })
  })
  return true
}

const createRequest = (
  run: Run,
  segmentId: string,
  payload: HumanPayload,
): HumanRequest => {
  const timeout =
    payload.kind === 'operation'
      ? (payload.request.timeoutSeconds ?? 300)
      : 86400

  return {
    id: randomUUID(),
    version: 1,
    runId: run.id,
    taskId: run.taskId,
    projectId: run.projectId,
    segmentId,
    payload,
    digest: createHash('sha256')
      .update(JSON.stringify({ runId: run.id, segmentId, payload }))
      .digest('hex'),
    status: 'pending',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + timeout * 1000).toISOString(),
    decidedAt: null,
    decision: null,
    actor: null,
    resolutionReason: null,
  }
}

const findHumanPayload = (result: CliRunResult): HumanPayload | undefined => {
  const call = result.toolCalls?.find(isHumanCall)
  if (call) return parseHumanCall(call)
  // 模型请求过人工处理，但每次都被工具拒绝且没有纠正成功：所有者从未看到请求，
  // 不能把随后的普通回答当成已获批准的正常完成。
  if (result.rejectedToolCalls?.some(isHumanCall))
    throw new Error('HUMAN_REQUEST_INVALID')
  return undefined
}

const humanToolName = (call: CliToolCall): string =>
  call.toolName.replace(/^mcp__agent_team__/, '')

const isHumanCall = (call: CliToolCall): boolean =>
  ['request_clarification', 'request_approval', 'request_plan_review'].includes(
    humanToolName(call),
  )

/** MCP 端已校验过一次；这里仍以领域契约为准，不符时给出明确原因而非通用执行失败。 */
const parseHumanCall = (call: CliToolCall): HumanPayload => {
  const name = humanToolName(call)

  const parsed = humanPayloadSchema.safeParse(
    name === 'request_plan_review'
      ? { ...(call.input as object | null), kind: 'plan' }
      : {
          kind: name === 'request_approval' ? 'operation' : 'clarification',
          request: call.input,
        },
  )

  if (!parsed.success) throw new Error('HUMAN_REQUEST_INVALID')
  return parsed.data
}
