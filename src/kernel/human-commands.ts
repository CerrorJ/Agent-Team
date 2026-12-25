import { assertExecutionTransition } from '../domain/run-state.js'
import {
  runSchema,
  taskSchema,
  type BusinessCommand,
  type Run,
} from './business-contracts.js'
import { HumanStore } from './human-store.js'
import type { HumanActor, HumanRequest } from './human-contracts.js'
import {
  assertHumanDecision,
  decidedRequest,
  continuationPrompt,
} from './human-decisions.js'
import { approveSpec, specDelivery } from './spec-approval.js'
import type { WorkspaceStore } from './workspace-store.js'

type HumanCommand = Extract<BusinessCommand, { type: 'human.resolve' }>

interface HumanResolution {
  store: WorkspaceStore
  command: HumanCommand
  actor: HumanActor
}

/** 确认产品方案会直接形成交付，所需的 Git 读取先于事务完成。 */
export const prepareHumanResolution = (
  input: HumanResolution,
): (() => { id: string }) => {
  const { store, command } = input
  const request = new HumanStore(store).get(command.requestId)
  const delivery = specDelivery(store, request, command.response)
  return () => resolveHumanRequest(input, delivery)
}

/** 同一 CommandLedger 事务中裁决；渠道不拥有另一套决定状态。身份由可信宿主注入。 */
export const resolveHumanRequest = (
  input: HumanResolution,
  delivery?: ReturnType<typeof specDelivery>,
): { id: string } => {
  const { store, command } = input
  const humans = new HumanStore(store)
  const request = humans.get(command.requestId)
  assertRequestCurrent(request, command)
  const run = currentWaitingRun(store, request)
  assertHumanDecision(request, command.response)

  const decided = decidedRequest({
    request,
    response: command.response,
    actor: input.actor,
  })

  humans.update(decided)
  const { payload } = decided
  if (payload.kind === 'spec' && delivery) {
    approveSpec({ store, run, payload, delivery })
    return { id: request.id }
  }
  // 不同意产品方案就是要求修改，拒绝危险操作则由 CLI 收尾汇报；其余拒绝结束本次执行。
  if (
    command.response.decision === 'rejected' &&
    payload.kind !== 'spec' &&
    payload.kind !== 'operation'
  ) {
    failWaitingRun(store, run, 'HUMAN_REQUEST_REJECTED')
    return { id: request.id }
  }
  continueWithDecision(store, run, decided)
  return { id: request.id }
}

/** 带着决定回到提出请求的同一会话；由调用方提供事务。 */
export const continueWithDecision = (
  store: WorkspaceStore,
  run: Run,
  decided: HumanRequest,
): void => {
  const segment = store.database
    .prepare('SELECT session_id FROM execution_segments WHERE id=?')
    .get(decided.segmentId)

  if (typeof segment?.session_id !== 'string' || !segment.session_id)
    throw new Error('HUMAN_SESSION_REQUIRED')
  assertExecutionTransition(run.status, 'queued')
  store.updateRun({
    ...run,
    version: run.version + 1,
    status: 'queued',
    processState: 'not_started',
    pendingHumanRequestId: null,
    continuation: {
      requestId: decided.id,
      sessionId: segment.session_id,
      prompt: continuationPrompt(decided),
    },
  })
}

const assertRequestCurrent = (
  request: HumanRequest,
  command: HumanCommand,
): void => {
  if (
    request.status === 'expired' ||
    Date.parse(request.expiresAt) <= Date.now()
  )
    throw new Error('HUMAN_REQUEST_EXPIRED')
  if (request.status !== 'pending') throw new Error('HUMAN_REQUEST_NOT_PENDING')
  if (
    request.version !== command.expectedVersion ||
    request.digest !== command.expectedDigest
  )
    throw new Error('VERSION_CONFLICT')
}

export const currentWaitingRun = (
  store: WorkspaceStore,
  request: HumanRequest,
): Run => {
  const run = store.get('runs', request.runId, runSchema)
  if (run.taskId !== request.taskId || run.projectId !== request.projectId)
    throw new Error('STALE_HUMAN_REQUEST')
  if (
    run.pendingHumanRequestId !== request.id ||
    !['waiting_input', 'waiting_approval'].includes(run.status)
  )
    throw new Error('STALE_HUMAN_REQUEST')
  if (run.processState !== 'confirmed_ended') throw new Error('STATE_UNCERTAIN')
  return run
}

export const failWaitingRun = (
  store: WorkspaceStore,
  run: Run,
  failureCode: string,
): void => {
  assertExecutionTransition(run.status, 'failed')
  store.updateRun({
    ...run,
    version: run.version + 1,
    status: 'failed',
    failureCode,
    endedAt: new Date().toISOString(),
    pendingHumanRequestId: null,
    continuation: null,
  })
  const task = store.get('tasks', run.taskId, taskSchema)
  store.updateTask({ ...task, version: task.version + 1, status: 'ready' })
}
