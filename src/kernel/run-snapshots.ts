import { enginePolicies } from './task-engine-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { ProductStore } from './product-store.js'
import { projectSchema, type Task } from './business-contracts.js'
import { requirementVersionSchema } from './product-contracts.js'
import { captureTaskEngine } from './task-engine.js'

/** 同一命令事务内捕获确切需求和角色版本；之后编辑只追加新版本。 */
export const captureBusinessConfiguration = (
  store: WorkspaceStore,
  task: Task,
) => ({
  ...captureTaskEngine(store, task),
  ...enginePolicies(task.engine),
  goalSnapshot: task.goal,
  ...(task.supplements?.length
    ? { supplementSnapshot: task.supplements.map((entry) => ({ ...entry })) }
    : {}),
  ...(task.attachments?.length ? { attachmentSnapshot: task.attachments } : {}),
  acceptanceSnapshot: task.acceptanceCriteria,
  projectContextSnapshot: captureProjectContext(store, task.projectId),
  requirementSnapshot: task.requirementRef
    ? new ProductStore(store).get(
        'requirement_versions',
        task.requirementRef,
        requirementVersionSchema,
      )
    : null,
})

const captureProjectContext = (store: WorkspaceStore, projectId: string) => {
  const { version, name, goal, description, defaultTeamId } = store.get(
    'projects',
    projectId,
    projectSchema,
  )

  return {
    projectId,
    projectVersion: version,
    name,
    goal,
    description,
    defaultTeamId,
  }
}
