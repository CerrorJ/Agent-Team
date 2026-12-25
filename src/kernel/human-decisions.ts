import type {
  HumanActor,
  HumanDecision,
  HumanRequest,
} from './human-contracts.js'
import { specRevisionPrompt } from './spec-approval.js'

/** 回答必须覆盖本次请求的确切题目，推荐项不能自动当作用户答案。 */
export const assertHumanDecision = (
  request: HumanRequest,
  response: HumanDecision,
): void => {
  if (response.decision === 'rejected') return
  if (request.payload.kind !== 'clarification') {
    if (response.decision !== 'approved')
      throw new Error('HUMAN_DECISION_INVALID')
    return
  }
  if (response.decision !== 'answered')
    throw new Error('HUMAN_DECISION_INVALID')
  const ids = response.answers.map((answer) => answer.questionId)
  const questions = request.payload.request.questions
  if (
    new Set(ids).size !== ids.length ||
    ids.length !== questions.length ||
    questions.some((question) => !ids.includes(question.id))
  )
    throw new Error('HUMAN_DECISION_INVALID')
}

export const decidedRequest = (input: {
  request: HumanRequest
  response: HumanDecision
  actor: HumanActor
}): HumanRequest => ({
  ...input.request,
  version: input.request.version + 1,
  status: input.response.decision,
  decision: input.response,
  actor: input.actor,
  decidedAt: new Date().toISOString(),
  resolutionReason:
    input.response.decision === 'rejected' ? input.response.reason : null,
})

export const continuationPrompt = (request: HumanRequest): string => {
  const prompt = formatContinuation(request)
  if (prompt.length > 40_000) throw new Error('HUMAN_DECISION_INVALID')
  return prompt
}

const formatContinuation = (request: HumanRequest): string => {
  const { payload } = request
  if (request.status === 'expired' && payload.kind === 'operation')
    return refusedOperation(payload.request.operation, '审批超时，无人处理')
  const response = request.decision
  if (!response) throw new Error('HUMAN_DECISION_INVALID')
  if (response.decision === 'answered')
    return `本次澄清的所有者回答：\n${JSON.stringify(response.answers)}\n按这些回答继续当前任务。不要修改已有配置快照。`
  if (response.decision === 'rejected')
    return payload.kind === 'operation'
      ? refusedOperation(payload.request.operation, response.reason)
      : specRevisionPrompt(response.reason)
  return `所有者已确认本次${payload.kind === 'operation' ? '单次操作请求' : '方案'}，请求摘要 ${request.digest}。\n${JSON.stringify(payload)}\n仅本请求有效，原工具权限保持；不要把本次确认当作其他操作的授权。继续当前任务。`
}

const refusedOperation = (operation: string, reason: string): string =>
  `所有者没有批准这次操作：${operation}\n原因：${reason}\n不要执行该操作，也不要换一种方式达到同样效果或重复提交同一请求。完成不依赖它的部分，然后把当前进展和受阻原因汇报给用户。`
