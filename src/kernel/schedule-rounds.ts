import { randomUUID } from 'node:crypto'
import { projectSchema, taskSchema, type Task } from './business-contracts.js'
import { createTask } from './catalog-commands.js'
import { createTeamTask } from './team-commands.js'
import { createTaskRun } from './run-commands.js'
import { resumableRun } from './conversation-resume.js'
import { executionBaseline, refreshedBaseline } from './run-workspace.js'
import { updateTaskRunInput } from './task-run-input.js'
import { taskSupplementLimit } from './task-run-input-contracts.js'
import { ProductStore } from './product-store.js'
import { teamVersionSchema } from './product-contracts.js'
import type { Schedule } from './schedule-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

interface RoundInput {
  store: WorkspaceStore
  dataDirectory: string
  schedule: Schedule
  scheduledFor: string
}

/** 发起一段新对话所需的内容；定时任务和飞书消息共用。 */
export type ConversationDraft = Pick<
  Schedule,
  'projectId' | 'title' | 'prompt' | 'target'
> &
  Partial<Pick<Schedule, 'engine'>>

/** 与 Agent-Team 一致，同一定时任务的每一轮都回到同一段对话。 */
export const prepareRound = (input: RoundInput) => {
  const { store, schedule, dataDirectory, scheduledFor } = input
  return prepareConversation({
    store,
    dataDirectory,
    draft: schedule,
    existing: reusableTask(store, schedule),
    scheduledFor,
  })
}

/** Git 检查在事务外完成；返回的闭包把消息与 Run 一起写入，失败时不留下半截对话。 */
export const prepareConversation = (input: {
  store: WorkspaceStore
  dataDirectory: string
  draft: ConversationDraft
  /** 已有对话时把内容作为新消息发送，否则另开一段。 */
  switchCli?: 'claude' | 'codex' | 'agy' | undefined
  existing?: Task | undefined
  scheduledFor?: string
}): (() => { taskId: string; runId: string }) => {
  const { store, draft, existing, dataDirectory, scheduledFor } = input
  const project = store.get('projects', draft.projectId, projectSchema)
  if (existing?.status === 'in_progress') throw new Error('RUN_ACTIVE')
  const source = existing ? resumableRun(store, existing) : undefined

  const baselineCommit =
    (scheduledFor && source && refreshedBaseline(project, source)) ||
    executionBaseline(project, source?.baselineCommit)

  return () => {
    const task = existing
      ? sendPrompt(store, existing, draft.prompt, input.switchCli)
      : openConversation(store, draft)

    const { id } = createTaskRun({
      store,
      task,
      baselineCommit,
      dataDirectory,
      source,
      ...(scheduledFor ? { scheduledFor } : {}),
    })

    return { taskId: task.id, runId: id }
  }
}

/** 对话已移除或消息达到上限时另开一段，不让长期计划因此停下。 */
const reusableTask = (
  store: WorkspaceStore,
  schedule: Schedule,
): Task | undefined => {
  if (!schedule.taskId) return undefined
  const task = store.get('tasks', schedule.taskId, taskSchema)
  const full = (task.supplements?.length ?? 0) >= taskSupplementLimit
  return task.archivedAt || full ? undefined : task
}

const sendPrompt = (
  store: WorkspaceStore,
  task: Task,
  text: string,
  cli?: 'claude' | 'codex' | 'agy',
): Task => {
  updateTaskRunInput(store, {
    type: 'task.updateRunInput',
    taskId: task.id,
    expectedVersion: task.version,
    supplement: { id: randomUUID(), text },
    ...(cli ? { cli } : {}),
  })
  return store.get('tasks', task.id, taskSchema)
}

const openConversation = (
  store: WorkspaceStore,
  draft: ConversationDraft,
): Task => {
  const { target } = draft

  const content = {
    projectId: draft.projectId,
    title: draft.title,
    goal: draft.prompt,
    acceptanceCriteria: draft.prompt,
    ...(draft.engine ? { engine: draft.engine } : {}),
  }

  const { id } =
    target.type === 'role'
      ? createTask(store, {
          type: 'task.create',
          roleId: target.roleId,
          ...content,
        })
      : createTeamTask(store, {
          type: 'team.createTask',
          teamId: target.teamId,
          expectedTeamVersion: latestTeam(store, target.teamId).version,
          ...content,
        })

  return store.get('tasks', id, taskSchema)
}

export const latestTeam = (store: WorkspaceStore, id: string) =>
  new ProductStore(store).get('team_versions', { id }, teamVersionSchema)
