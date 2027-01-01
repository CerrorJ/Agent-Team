import { steerRun } from './run-steer.js'
import { resolveAttachments } from './attachment-store.js'
import type { BusinessCommand } from './business-contracts.js'
import { requestCompaction } from './context-compaction.js'
import type { HumanActor } from './human-contracts.js'
import { prepareProjectDirectory } from './project-directory.js'
import { prepareRunReconcile } from './run-reconcile.js'
import { archiveTask } from './task-archive.js'
import { prepareIntegration, renameTask } from './task-integration.js'
import { updateTaskRunInput } from './task-run-input.js'
import type { TaskUpdateRunInput } from './task-run-input-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

const recordTypes = [
  'task.archive',
  'task.rename',
  'task.releaseWorkspace',
  'task.updateRunInput',
  'task.compact',
  'delivery.merge',
  'run.reconcile',
  'run.steer',
  'project.confirmDirectory',
] as const

/** 只修正或处置已有记录、不产生新执行的命令。 */
type RecordCommand = Extract<
  BusinessCommand,
  { type: (typeof recordTypes)[number] }
>

export const isRecordCommand = (
  command: BusinessCommand,
): command is RecordCommand =>
  (recordTypes as readonly string[]).includes(command.type)

export const prepareRecordCommand = (input: {
  store: WorkspaceStore
  command: RecordCommand
  actor: HumanActor
  dataDirectory: string
}): (() => { id: string }) => {
  const { store, command, actor, dataDirectory } = input
  switch (command.type) {
    case 'task.archive':
      return () => archiveTask(store, command)
    case 'task.rename':
      return () => renameTask(store, command)
    case 'task.updateRunInput':
      return prepareRunInput(store, command, dataDirectory)
    case 'task.compact':
      return () => requestCompaction(store, command)
    case 'delivery.merge':
    case 'task.releaseWorkspace':
      return prepareIntegration({ store, command, dataDirectory })
    case 'run.steer':
      return () => steerRun(store, command)
    case 'run.reconcile':
      return prepareRunReconcile({ store, command, actor })
    case 'project.confirmDirectory':
      return prepareProjectDirectory({ store, command })
  }
}

/** 附件在事务外核对，事务内只写入任务。 */
const prepareRunInput = (
  store: WorkspaceStore,
  command: TaskUpdateRunInput,
  dataDirectory: string,
): (() => { id: string }) => {
  const attachments = resolveAttachments(
    dataDirectory,
    command.supplement?.attachmentIds,
  )

  return () => updateTaskRunInput(store, command, attachments)
}
