import { randomUUID } from 'node:crypto'
import type { SpecPayload } from '../domain/spec-request.js'
import { assertExecutionTransition } from '../domain/run-state.js'
import { runSchema, taskSchema, type Run } from './business-contracts.js'
import type { HumanDecision, HumanRequest } from './human-contracts.js'
import { completedStatus } from './run-outcome.js'
import { collectWorkspaceDelivery } from './run-workspace.js'
import type { WorkspaceStore } from './workspace-store.js'

type Delivery = ReturnType<typeof collectWorkspaceDelivery>

/** Git 读取在事务外完成；只有确认产品方案才会直接形成交付。 */
export const specDelivery = (
  store: WorkspaceStore,
  request: HumanRequest,
  response: HumanDecision,
): Delivery | undefined => {
  if (request.payload.kind !== 'spec' || response.decision !== 'approved')
    return undefined
  const run = store.get('runs', request.runId, runSchema)
  return run.pendingHumanRequestId === request.id
    ? collectWorkspaceDelivery(run)
    : undefined
}

/**
 * 用户确认方案即完成本次交付，不再另行验收，也不自动进入实现（与 Agent-Team 一致）；
 * 方案由团队成员提交时，结论随成员的完成交回主理人。
 */
export const approveSpec = (input: {
  store: WorkspaceStore
  run: Run
  payload: SpecPayload
  delivery: Delivery
}): void => {
  const { store, run, payload, delivery } = input
  const now = new Date().toISOString()
  assertExecutionTransition(run.status, 'succeeded')
  store.updateRun({
    ...run,
    version: run.version + 1,
    status: 'succeeded',
    endedAt: now,
    failureCode: null,
    pendingHumanRequestId: null,
    continuation: null,
  })
  const task = store.get('tasks', run.taskId, taskSchema)
  const status = completedStatus(task, run)
  store.updateTask({
    ...task,
    version: task.version + 1,
    status: status === 'in_review' ? 'done' : status,
  })
  const deliveryId = randomUUID()
  store.addDelivery({
    id: deliveryId,
    version: run.attempt,
    runId: run.id,
    taskId: run.taskId,
    answer: approvedAnswer(payload),
    ...delivery,
    createdAt: now,
  })
  if (status !== 'in_review') return
  store.addAcceptance({
    id: randomUUID(),
    deliveryId,
    taskId: run.taskId,
    decision: 'accepted',
    reason: '',
    actor: 'local-owner',
    createdAt: now,
  })
}

const approvedAnswer = (payload: SpecPayload): string =>
  [
    `产品方案“${payload.title}”已由用户确认。`,
    payload.summary,
    `方案文档：${payload.spec.path}`,
    `实现任务：\n${payload.tickets.map((ticket) => `- ${ticket.path}`).join('\n')}`,
  ].join('\n\n')

export const specRevisionPrompt = (reason: string): string =>
  [
    '用户看过这份产品方案，要求修改：',
    reason,
    '请在原文件上修改，完成后重新提交等待确认，不要实现代码。',
  ].join('\n')
