import {
  taskSchema,
  roleVersionSchema,
  type RoleVersion,
  type Task,
} from './business-contracts.js'
import { ProductStore } from './product-store.js'
import { modelProfileSchema } from './product-contracts.js'
import {
  taskSupplementLimit,
  type TaskUpdateRunInput,
} from './task-run-input-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 写入任务的下一次执行输入；Run 快照、审批和同一次 Run 的续接均独立保存。 */
export const updateTaskRunInput = (
  store: WorkspaceStore,
  command: TaskUpdateRunInput,
) => {
  const task = store.get('tasks', command.taskId, taskSchema)
  const { supplement, modelProfileRef } = command

  const existing = task.supplements?.find(
    (entry) => entry.id === supplement?.id,
  )

  if (existing) {
    if (existing.text !== supplement?.text)
      throw new Error('IDEMPOTENCY_CONFLICT')

    return { id: task.id }
  }

  assertTaskInputEditable(task, command)
  if (modelProfileRef) {
    const role = store.get('role_versions', task.roleId, roleVersionSchema)

    resolveTaskModel(store, modelProfileRef, role.cli)
  }

  store.updateTask({
    ...task,
    version: task.version + 1,
    ...(supplement
      ? {
          supplements: [
            ...(task.supplements ?? []),
            { ...supplement, createdAt: new Date().toISOString() },
          ],
        }
      : {}),
    ...(modelProfileRef === undefined
      ? {}
      : { runModelProfileRef: modelProfileRef }),
  })

  return { id: task.id }
}

const assertTaskInputEditable = (
  task: Task,
  command: TaskUpdateRunInput,
): void => {
  if (task.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT')
  if (task.purpose === 'role_trial' || task.purpose === 'team_parent')
    throw new Error('TASK_NOT_EXECUTABLE')
  if (task.status === 'done') throw new Error('TASK_INPUT_CLOSED')

  if (!command.supplement && command.modelProfileRef === undefined)
    throw new Error('VALIDATION_FAILED')
  if (command.supplement && task.supplements?.length === taskSupplementLimit)
    throw new Error('TASK_SUPPLEMENT_LIMIT')
}

export const captureTaskRole = (
  store: WorkspaceStore,
  task: Task,
): RoleVersion => {
  const role = store.get('role_versions', task.roleId, roleVersionSchema)
  if (!task.runModelProfileRef) return role
  const profile = resolveTaskModel(store, task.runModelProfileRef, role.cli)
  return { ...role, model: profile.model, modelProfileSnapshot: profile }
}

const resolveTaskModel = (
  store: WorkspaceStore,
  ref: NonNullable<Task['runModelProfileRef']>,
  cli: RoleVersion['cli'],
) => {
  const profile = new ProductStore(store).get(
    'model_profiles',
    ref,
    modelProfileSchema,
  )

  if (profile.cli !== cli) throw new Error('CLI_MODEL_MISMATCH')
  return profile
}
