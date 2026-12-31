import { enginePolicies } from './task-engine-contracts.js'
import {
  taskSchema,
  roleVersionSchema,
  type Task,
} from './business-contracts.js'
import { assertHandoff } from './cli-handoff.js'
import {
  assertEngineModel,
  assertEnginePermission,
  taskCli,
} from './task-engine.js'
import type { EngineModel } from './task-engine-contracts.js'
import {
  taskSupplementLimit,
  type SupplementDelivery,
  type SupplementInput,
  type TaskUpdateRunInput,
} from './task-run-input-contracts.js'
import type { Attachment } from './attachment-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { assertDirectlyExecutable } from './execution-eligibility.js'
import { assertTaskNotArchived } from './task-archive.js'

/** 写入任务的下一次执行输入；Run 快照、审批和同一次 Run 的续接均独立保存。 */
export const updateTaskRunInput = (
  store: WorkspaceStore,
  command: TaskUpdateRunInput,
  attachments: Attachment[] = [],
) => {
  const task = store.get('tasks', command.taskId, taskSchema)
  assertTaskNotArchived(task)
  const { supplement, model } = command

  const existing = hasSavedSupplement(task, supplement)
  if (existing && sameCli(task, command) && !newModelSelection(task, model))
    return { id: task.id }

  // 回执丢失后可能在同一条已保存消息上改选模型，仍需验证最新版本且只能更新模型。
  const newSupplement = existing ? undefined : supplement

  assertTaskInputEditable(task, { ...command, supplement: newSupplement })
  store.updateTask(
    {
      ...task,
      version: task.version + 1,
      status: reopens(task, newSupplement) ? 'ready' : task.status,
      ...(newSupplement
        ? {
            supplements: [
              ...(task.supplements ?? []),
              {
                id: newSupplement.id,
                text: newSupplement.text,
                createdAt: new Date().toISOString(),
                ...(attachments.length ? { attachments } : {}),
              },
            ],
          }
        : {}),
      ...selectedEngine(store, task, { ...command, supplement: newSupplement }),
    },
    'task.run_input_changed',
  )

  return { id: task.id }
}

/** 执行中插话与普通消息存在同一处；同一条消息重复提交直接返回，不再次写入。 */
export const addSupplement = (
  store: WorkspaceStore,
  task: Task,
  message: SupplementInput,
  delivery: () => SupplementDelivery,
): void => {
  assertTaskNotArchived(task)
  if (hasSavedSupplement(task, message)) return
  assertDirectlyExecutable(task)
  assertSupplementCapacity(task)
  store.updateTask(
    {
      ...task,
      version: task.version + 1,
      status: reopens(task, message) ? 'ready' : task.status,
      supplements: [
        ...(task.supplements ?? []),
        {
          ...message,
          createdAt: new Date().toISOString(),
          delivery: delivery(),
        },
      ],
    },
    'task.run_input_changed',
  )
}

const assertSupplementCapacity = (task: Task): void => {
  if ((task.supplements?.length ?? 0) >= taskSupplementLimit)
    throw new Error('TASK_SUPPLEMENT_LIMIT')
}

/** 新消息就是要求接着做：待验收和已完成的对话都回到可执行，不必先走一次退回。 */
const reopens = (
  task: Task,
  supplement: TaskUpdateRunInput['supplement'],
): boolean =>
  task.status === 'done' ||
  (task.status === 'in_review' && !!supplement && !task.parentTaskId)

/** 引擎只作用于新执行，旧执行快照保留当时的选择。 */
const selectedEngine = (
  store: WorkspaceStore,
  task: Task,
  command: TaskUpdateRunInput,
): Pick<Task, 'engine' | 'runModelProfileRef'> => {
  if (!command.cli && command.model === undefined) return {}
  const role = store.get('role_versions', task.roleId, roleVersionSchema)
  const current = taskCli(store, task, role)
  const cli = command.cli ?? current
  assertEnginePermission(role, cli)
  if (cli !== current) assertHandoff(store, task, Boolean(command.supplement))
  if (cli === current && command.model === undefined) return {}
  const model = command.model
  assertEngineModel(store, cli, model)
  return {
    engine: {
      cli,
      ...enginePolicies(task.engine),
      ...(model ? { selection: model } : {}),
    },
    runModelProfileRef: null,
  }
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

const sameCli = (task: Task, command: TaskUpdateRunInput) =>
  !command.cli || command.cli === task.engine?.cli

const newModelSelection = (
  task: Task,
  next: EngineModel | null | undefined,
): boolean =>
  next !== undefined &&
  JSON.stringify(next) !== JSON.stringify(task.engine?.selection ?? null)

const assertTaskInputEditable = (
  task: Task,
  command: TaskUpdateRunInput,
): void => {
  if (task.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT')
  assertDirectlyExecutable(task)
  if (task.status === 'done') assertReopenable(task, command)

  if (!command.supplement && command.model === undefined)
    throw new Error('VALIDATION_FAILED')
  if (command.supplement) assertSupplementCapacity(task)
}

/** 已完成的对话仍可继续发消息；编排子任务的结论已被下游引用，不能单独重开。 */
const assertReopenable = (task: Task, command: TaskUpdateRunInput): void => {
  if (!command.supplement || task.parentTaskId)
    throw new Error('TASK_INPUT_CLOSED')
}
