import {
  deliverySchema,
  projectSchema,
  runSchema,
  taskSchema,
} from './business-contracts.js'
import { taskStatusCard } from './feishu-card.js'
import { HumanStore } from './human-store.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 卡片只由已提交的业务状态生成；群话题和私聊共用同一份内容。 */
export const conversationCard = (input: {
  store: WorkspaceStore
  taskId: string
  runId?: string | undefined
  binding: { id: string; version: number }
}): string => {
  const { store, runId, binding } = input
  const task = store.get('tasks', input.taskId, taskSchema)
  const project = store.get('projects', task.projectId, projectSchema)
  const run = runId ? store.get('runs', runId, runSchema) : undefined

  const request = run
    ? new HumanStore(store)
        .list()
        .filter((item) => item.runId === run.id)
        .at(-1)
    : undefined

  const result =
    run &&
    store.database
      .prepare('SELECT id FROM deliveries WHERE run_id=?')
      .get(run.id)

  return JSON.stringify(
    taskStatusCard({
      task,
      ...(project.isDefault ? {} : { projectName: project.name }),
      ...(run ? { run } : {}),
      ...(request ? { request } : {}),
      ...(result
        ? {
            delivery: store.get('deliveries', String(result.id), deliverySchema)
              .answer,
          }
        : {}),
      bindingId: binding.id,
      bindingVersion: binding.version,
    }),
  )
}
