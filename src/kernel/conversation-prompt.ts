import {
  acceptanceSchema,
  deliverySchema,
  runSchema,
  taskSchema,
  type Run,
  type Task,
} from './business-contracts.js'
import { approvalBoundary, executionPrompt } from './run-prompt.js'
import { historyContext } from './history-sessions.js'
import { runInputContext } from './run-inputs.js'
import {
  leadContext,
  memberContext,
  unreturnedResults,
} from './team-prompts.js'
import type { WorkspaceStore } from './workspace-store.js'

/**
 * 续接同一 CLI 会话时只送新消息：目标、角色和历史已在会话里，重复整段会让模型当成新任务。
 * 会话不可用而目录仍在时，送完整任务并说明目录里已有改动；成员接到新交接时同样送完整任务。
 */
export const conversationPrompt = (store: WorkspaceStore, run: Run): string => {
  const task = store.get('tasks', run.taskId, taskSchema)

  const source = run.resume?.sessionId
    ? store.get('runs', run.resume.sourceRunId, runSchema)
    : undefined

  const followUp = source?.taskId === run.taskId ? source : undefined

  const message = followUp
    ? followUpMessage(store, followUp, run)
    : executionPrompt(run) + runInputContext(store, run) + historyContext(run)

  return (
    message +
    scheduleContext(run) +
    teamContext(store, task, { run, followUp: !!followUp })
  )
}

/** 每轮内容相同，不说明的话模型会当成重复消息，只回答“已经完成”。 */
const scheduleContext = (run: Run): string =>
  run.scheduledFor
    ? `\n这是定时任务的新一轮执行，计划触发时间：${run.scheduledFor}。请直接按任务要求重新执行一遍，不要用之前的结论代替。`
    : ''

const teamContext = (
  store: WorkspaceStore,
  task: Task,
  { run, followUp }: { run: Run; followUp: boolean },
): string => {
  if (task.collaboration)
    return (
      (followUp ? '' : leadContext(store, task)) +
      unreturnedResults(store, task, run)
    )
  if (!task.dispatch || !task.parentTaskId) return ''
  const parent = store.get('tasks', task.parentTaskId, taskSchema)
  return memberContext(task, parent)
}

const followUpMessage = (
  store: WorkspaceStore,
  source: Run,
  run: Run,
): string =>
  [
    roleChange(source, run),
    newMessages(store, source, run) || unfinishedNotice(source),
    '当前工作目录保留了此前的改动，请在此基础上继续，不要从头重做。',
    approvalBoundary,
  ]
    .filter(Boolean)
    .join('\n')

const roleChange = (source: Run, run: Run): string => {
  const { roleSnapshot: role } = run
  if (
    source.roleSnapshot.id === role.id &&
    source.roleSnapshot.version === role.version
  )
    return ''
  return `你的职责已更新，从现在起按以下要求工作：${role.responsibility}`
}

const newMessages = (store: WorkspaceStore, source: Run, run: Run): string => {
  const sent = new Set(source.supplementSnapshot?.map((entry) => entry.id))

  return [
    returnedReason(store, source),
    ...(run.supplementSnapshot ?? [])
      .filter((entry) => !sent.has(entry.id))
      .map((entry) => entry.text),
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** 只取来源执行自己的退回意见；更早的意见已在会话里，不重复发送。 */
const returnedReason = (store: WorkspaceStore, source: Run): string => {
  const delivery = store
    .list('deliveries', deliverySchema)
    .find((item) => item.runId === source.id)

  if (!delivery) return ''
  return (
    store
      .list('acceptances', acceptanceSchema)
      .find((item) => item.deliveryId === delivery.id)?.reason ?? ''
  )
}

const unfinishedNotice = (source: Run): string =>
  source.status === 'succeeded'
    ? '请核对当前结果，并继续完成任务。'
    : '上一次执行没有正常完成。请先核对工作目录的现状，再继续完成原任务。'
