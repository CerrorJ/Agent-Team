import { randomUUID } from 'node:crypto'
import { assertExecutionTransition } from '../domain/run-state.js'
import {
  projectSchema,
  runSchema,
  taskSchema,
  type BusinessCommand,
  type Run,
  type Task,
} from './business-contracts.js'
import {
  executionBaseline,
  inspectExecutionWorkspace,
  plannedRunWorkspace,
} from './run-workspace.js'
import type { WorkspaceStore } from './workspace-store.js'
import { captureBusinessConfiguration } from './run-snapshots.js'
import { captureHistorySession } from './history-sessions.js'
import { captureRunTools } from './run-tools.js'
import { assertTaskCanStart, taskForStart } from './execution-eligibility.js'
import { retryFeedback } from './run-feedback.js'
import { assertExecutionFingerprint } from './execution-plan.js'
import { stopWaitingRun } from './human-stop.js'
import { activeMemberRun, stopWaitingLead } from './team-stop.js'
import { createResume, resumableRun } from './conversation-resume.js'

export type RunCommand = Extract<
  BusinessCommand,
  { type: 'run.start' | 'run.retry' | 'run.stop' }
>

export const prepareRunCommand = (input: {
  store: WorkspaceStore
  command: RunCommand
  dataDirectory: string
}): (() => { id: string }) => {
  const { store, command } = input
  if (command.type === 'run.stop') return () => stopRun(store, command)
  const task = taskForStart(store, command)
  const project = store.get('projects', task.projectId, projectSchema)

  const source = resumableRun(store, task)

  const repository = command.expectedConfigurationFingerprint
    ? inspectExecutionWorkspace(project, source?.baselineCommit)
    : undefined

  const baselineCommit =
    repository?.baselineCommit ??
    executionBaseline(project, source?.baselineCommit)

  return () => {
    assertExecutionFingerprint(store, command, repository)
    return createTaskRun({
      store,
      task,
      baselineCommit,
      dataDirectory: input.dataDirectory,
      source,
    })
  }
}

export const createTaskRun = (input: {
  store: WorkspaceStore
  task: Task
  baselineCommit: string
  /** 沿用已有目录时不需要。 */
  dataDirectory?: string
  /** 同一对话上一次真正启动过的执行；缺省时新建目录与会话。 */
  source?: Run | undefined
  scheduledFor?: string
}) => {
  const { store, task, source } = input
  assertTaskCanStart(store, task)

  const previous = store
    .list('runs', runSchema)
    .filter((run) => run.taskId === task.id)

  const id = randomUUID()
  const configuration = captureBusinessConfiguration(store, task)

  assertWorkspace(previous, configuration.roleSnapshot, source)

  const run: Run = {
    id,
    version: 1,
    taskId: task.id,
    projectId: task.projectId,
    attempt: previous.length + 1,
    retryOfRunId: previous.at(-1)?.id ?? null,
    status: 'queued',
    ...configuration,
    ...originFields(task, input.scheduledFor),
    ...sessionFields({ store, task, previous }, configuration.roleSnapshot),
    baselineCommit: input.baselineCommit,
    feedbackSnapshot: retryFeedback(store, previous.at(-1)),
    ...plannedRunWorkspace({
      project: store.get('projects', task.projectId, projectSchema),
      baselineCommit: input.baselineCommit,
      dataDirectory: input.dataDirectory,
      runId: id,
      source,
    }),
    ...resumeFields({ store, source, task }, configuration.roleSnapshot),
    createdAt: new Date().toISOString(),
    startedAt: null,
    endedAt: null,
    processState: 'not_started',
    failureCode: null,
  }

  isolateAttachments(run, previous)
  store.addRun(run)
  store.updateTask(startedTask(task))
  return { id }
}

// 只给本次引擎切换之后新增的附件授权。历史记录仍保留在原任务和旧 Run。
const isolateAttachments = (run: Run, previous: Run[]) => {
  const boundary = previous
    .filter((item) => item.roleSnapshot.cli !== run.roleSnapshot.cli)
    .at(-1)

  if (!boundary) return
  delete run.attachmentSnapshot
  delete run.historySessionId
  const old = new Set(boundary.supplementSnapshot?.map((note) => note.id))
  for (const note of run.supplementSnapshot ?? [])
    if (old.has(note.id)) delete note.attachments
}

/** 清理过的目录会随本次执行重建，不再是已清理状态。 */
const startedTask = (task: Task): Task => {
  const { workspaceReleasedAt: _released, ...current } = task
  return { ...current, status: 'in_progress', version: task.version + 1 }
}

const originFields = (
  task: Task,
  scheduledFor: string | undefined,
): Pick<Run, 'purpose' | 'teamRound' | 'scheduledFor'> => ({
  purpose: 'task',
  ...(task.collaboration ? { teamRound: 0 } : {}),
  ...(scheduledFor ? { scheduledFor } : {}),
})

/** 工具权限与历史会话随本次执行固定，之后修改角色不影响它。 */
const sessionFields = (
  input: { store: WorkspaceStore; task: Task; previous: Run[] },
  role: Run['roleSnapshot'],
): Pick<Run, 'appTools' | 'historySessionId'> => ({
  ...captureRunTools(input.store, input.task, role),
  ...captureHistorySession(input.store, input.task, input.previous),
})

const resumeFields = (
  input: { store: WorkspaceStore; source: Run | undefined; task: Task },
  role: Run['roleSnapshot'],
): Pick<Run, 'resume'> => {
  const { source } = input
  return source ? { resume: createResume({ ...input, source, role }) } : {}
}

const stopRun = (
  store: WorkspaceStore,
  command: Extract<RunCommand, { type: 'run.stop' }>,
) => {
  const run = store.get('runs', command.runId, runSchema)
  if (run.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT: 执行已改变')
  if (run.processState === 'uncertain') throw new Error('STATE_UNCERTAIN')
  if (run.status === 'waiting_team') {
    const member = activeMemberRun(store, run)
    if (member) stopActiveRun(store, member)
    stopWaitingLead(store, run)
    return { id: run.id }
  }
  return stopActiveRun(store, run)
}

const stopActiveRun = (store: WorkspaceStore, run: Run): { id: string } => {
  if (['waiting_input', 'waiting_approval'].includes(run.status)) {
    stopWaitingRun(store, run)
    return { id: run.id }
  }
  const status = run.status === 'queued' ? 'cancelled' : 'stopping'
  assertExecutionTransition(run.status, status)
  store.updateRun({
    ...run,
    status,
    version: run.version + 1,
    endedAt: status === 'cancelled' ? new Date().toISOString() : null,
    processState: status === 'cancelled' ? 'confirmed_ended' : run.processState,
  })
  if (status === 'cancelled') {
    const task = store.get('tasks', run.taskId, taskSchema)
    store.updateTask({ ...task, version: task.version + 1, status: 'ready' })
  }
  return { id: run.id }
}

const assertWorkspace = (
  previous: Run[],
  role: Run['roleSnapshot'],
  source?: Run,
) => {
  const lastStarted = previous.filter((item) => item.startedAt).at(-1)
  if (lastStarted && lastStarted.roleSnapshot.cli !== role.cli && !source)
    throw new Error('HANDOFF_WORKSPACE_MISSING')
}
