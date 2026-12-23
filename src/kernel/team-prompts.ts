import {
  deliverySchema,
  taskSchema,
  type Run,
  type Task,
} from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { availableSubstitutes, memberKey, teamMembers } from './team-roster.js'

const answerLimit = 20_000

/** 主理人的团队说明：名单、派活规则与用户的分工建议。没有其他成员时独自完成。 */
export const leadContext = (store: WorkspaceStore, parent: Task): string => {
  const members = teamMembers(store, parent)
  const guidance = parent.collaboration!.guidance
  return [
    `\n\n你是团队“${parent.teamSnapshot!.name}”的主理人，负责理解目标、安排成员、汇总结果并直接交付给用户。`,
    parent.teamSnapshot!.description
      ? `团队说明：${parent.teamSnapshot!.description}`
      : '',
    members.length ? '可以派活的成员：' : '团队没有其他成员，请自己完成。',
    ...members.map(
      ({ role }) =>
        `- ${memberKey(role)}（${role.name}）：${role.responsibility}`,
    ),
    members.length ? dispatchRules : '',
    guidance ? `用户给出的分工建议，请优先参考：${guidance}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

const dispatchRules = [
  '需要成员参与时使用 dispatch_task（没有该工具时按结构化输出协议提交 kind=dispatch），一次派给一位；提交后立即结束本轮，成员完成后系统会把结果交回给你继续。',
  '所有成员共用当前工作目录，能看到彼此的改动。简单的事可以自己完成，不必为了派活而派活。',
  '涉及代码改动时，完成后请安排另一位成员复核（review 填 true），复核发现问题就继续派活修改；若没有安排复核，在最终结论里如实说明。',
  '不需要用户逐步验收。只有目标确实不清楚、存在危险操作，或成员失败且你无法处理时，才向用户提出。',
  '全部完成后，直接给出面向用户的最终结论。',
].join('\n')

/** 成员只看到交办内容；结论由系统交回主理人，不与用户直接沟通结果。 */
export const memberContext = (task: Task, parent: Task): string => {
  const replaced = task.dispatch?.replacedRoleId
  return [
    `\n\n这是团队“${parent.teamSnapshot!.name}”中的一次协作，整体目标：${parent.title}。`,
    replaced
      ? '原定成员的模型后端当前不可用，由你接替。请基于工作目录的现场继续推进。'
      : '',
    '工作目录与团队其他成员共用，可能已有他们的改动，不要覆盖或撤销无关内容。',
    task.dispatch?.review
      ? '本次是复核：请核对实际文件与要求是否一致，逐条给出问题和依据，不要顺手修改。'
      : '',
    '完成后在回复中直接给出结论，系统会把它交回主理人；不要尝试联系其他成员。',
  ]
    .filter(Boolean)
    .join('\n')
}

export const dispatchRefusal = (reason: string): string =>
  `这次派活没有执行：${reason}\n请改派其他成员、自己完成，或在确实无法继续时向用户说明。`

export const dispatchReturn = (input: {
  store: WorkspaceStore
  parent: Task
  child: Task
  member: Run
  messages: string[]
  lastRound: boolean
}): string => {
  const { messages } = input
  return [
    memberResult(input),
    messages.length
      ? `用户在此期间补充：\n${messages.join('\n\n').slice(0, 8_000)}`
      : '',
    input.lastRound
      ? '协作轮次已用完，不能再派活。请基于现有结果直接给出面向用户的最终结论，并说明未完成的部分。'
      : '请基于这份结果继续：仍需成员参与时继续派活；已经可以交付时，直接给出面向用户的最终结论。',
  ]
    .filter(Boolean)
    .join('\n\n')
}

const memberResult = (input: {
  store: WorkspaceStore
  parent: Task
  child: Task
  member: Run
}): string => {
  const { store, parent, child, member } = input
  const name = member.roleSnapshot.name
  if (member.status === 'succeeded')
    return `${name} 已完成“${child.title}”，结果如下：\n${answerOf(store, member.id)}`
  if (member.status === 'stopped' || member.status === 'cancelled')
    return `“${child.title}”（${name}）已被用户停止，没有完整结果。`
  const substitutes = availableSubstitutes(store, parent, member.roleSnapshot)
  return [
    `${name} 执行“${child.title}”时失败，原因代码：${member.failureCode ?? '未知'}。工作目录保留了现场。`,
    substitutes.length
      ? `同组可接替的成员：${substitutes.map(({ role }) => `${memberKey(role)}（${role.name}）`).join('、')}。`
      : '',
  ]
    .filter(Boolean)
    .join('\n')
}

const answerOf = (store: WorkspaceStore, runId: string): string => {
  const answer =
    store
      .list('deliveries', deliverySchema)
      .find((delivery) => delivery.runId === runId)?.answer ?? ''

  return answer.length <= answerLimit
    ? answer
    : `${answer.slice(0, answerLimit)}\n[结果已截断：保留前 ${answerLimit} / ${answer.length} 字符]`
}

/** 上次因轮次上限或停止而没能交回的结果，在用户继续对话时补给主理人。 */
export const unreturnedResults = (
  store: WorkspaceStore,
  parent: Task,
  run: Run,
): string => {
  const results = store
    .list('tasks', taskSchema)
    .filter(
      ({ parentTaskId, dispatch }) =>
        parentTaskId === parent.id &&
        dispatch?.leadRunId === run.retryOfRunId &&
        !dispatch?.returned,
    )
    .map((task) => ({ task, answer: deliveredAnswer(store, task.id) }))
    .filter((item) => item.answer)
    .map((item) => `“${item.task.title}”：${item.answer}`)

  return results.length
    ? `\n\n以下成员结果此前没有交回给你：\n${results.join('\n\n').slice(0, answerLimit)}`
    : ''
}

const deliveredAnswer = (store: WorkspaceStore, taskId: string): string =>
  store
    .list('deliveries', deliverySchema)
    .filter((delivery) => delivery.taskId === taskId)
    .at(-1)?.answer ?? ''
