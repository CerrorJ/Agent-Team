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
import { assertTaskNotArchived } from './task-archive.js'

/** 写入任务的下一次执行输入；Run 快照、审批和同一次 Run 的续接均独立保存。 */
export const updateTaskRunInput = (
  store: WorkspaceStore,
  command: TaskUpdateRunInput,
) => {
  const task = store.get('tasks', command.taskId, taskSchema)
  assertTaskNotArchived(task)
  const { supplement, modelProfileRef } = command

  const existing = hasSavedSupplement(task, supplement)
  if (existing && !newModelSelection(task, modelProfileRef))
    return { id: task.id }

  // 回执丢失后可能在同一条已保存消息上改选模型，仍需验证最新版本且只能更新模型。
  const newSupplement = existing ? undefined : supplement

  assertTaskInputEditable(task, { ...command, supplement: newSupplement })
  if (modelProfileRef) {
    const role = store.get('role_versions', task.roleId, roleVersionSchema)

    resolveTaskModel(store, modelProfileRef, role.cli)
  }

  store.updateTask(
    {
      ...task,
      version: task.version + 1,
      ...(newSupplement
        ? {
            supplements: [
              ...(task.supplements ?? []),
              { ...newSupplement, createdAt: new Date().toISOString() },
            ],
          }
        : {}),
      ...(modelProfileRef === undefined
        ? {}
        : { runModelProfileRef: modelProfileRef }),
    },
    'task.run_input_changed',
  )

  return { id: task.id }
}

const hasSavedSupplement = (
  task: Task,
  supplement: TaskUpdateRunInput['supplement'],
): boolean => {
  if (!supplement) return false
  const existing = task.supplements?.find((entry) => entry.id === supplement.id)

  if (!existing) return false
  if (existing.text !== supplement.text) throw new Error('IDEMPOTENCY_CONFLICT')
  return true
}

const newModelSelection = (
  task: Task,
  next: TaskUpdateRunInput['modelProfileRef'],
): boolean => {
  if (next === undefined) return false
  const prior = task.runModelProfileRef

  return prior?.id !== next?.id || prior?.version !== next?.version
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
