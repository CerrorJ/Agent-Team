import { randomUUID } from 'node:crypto'
import { configureProject, registerProject } from './project-settings.js'
import {
  projectSchema,
  roleVersionSchema,
  type BusinessCommand,
  type RoleVersion,
  type Task,
} from './business-contracts.js'
import { prepareDefaultProject } from './default-project.js'
import { inspectProjectRegistration } from './git-workspace.js'
import { assertHistorySession } from './history-sessions.js'
import type { WorkspaceStore } from './workspace-store.js'
import { ProductStore } from './product-store.js'
import { RoleReadinessStore } from './role-readiness-store.js'
import { SkillStore } from './skill-store.js'
import { resolveAttachments } from './attachment-store.js'
import type { Attachment } from './attachment-contracts.js'
import { resolveTaskEngine, assertEnginePermission } from './task-engine.js'
import { resolveRoleConfiguration } from './role-configuration.js'
import { copyRole } from './role-copy.js'
import { assertNotBuiltin } from './builtin-roles.js'
import { assertNotArchived } from './role-archive.js'
import { resolveRoleFeishu } from './role-feishu-binding.js'
import {
  modelProfileSchema,
  requirementVersionSchema,
} from './product-contracts.js'

export type CatalogCommand = Extract<
  BusinessCommand,
  {
    type:
      | 'project.create'
      | 'project.ensureDefault'
      | 'project.configure'
      | 'role.save'
      | 'role.copy'
      | 'task.create'
  }
>

/** Git 只读预检在事务外完成；返回的闭包只执行本地业务写入。 */
export const prepareCatalogCommand = (input: {
  store: WorkspaceStore
  command: CatalogCommand
  dataDirectory: string
}): (() => { id: string }) => {
  const { command, store } = input
  switch (command.type) {
    case 'project.ensureDefault':
      return prepareDefaultProject(store, input.dataDirectory)
    case 'project.create': {
      const inspected = inspectProjectRegistration(command)
      return () => registerProject({ store, command, inspected })
    }
    case 'project.configure':
      return () => configureProject(store, command)
    case 'role.save':
      return () => saveRole(store, command)
    case 'role.copy':
      return () => copyRole({ store, command })
    case 'task.create': {
      const attachments = resolveAttachments(
        input.dataDirectory,
        command.attachmentIds,
      )

      return () => createTask(store, command, attachments)
    }
  }
}

const saveRole = (
  store: WorkspaceStore,
  command: Extract<BusinessCommand, { type: 'role.save' }>,
) => {
  if (!command.id && command.expectedVersion !== 0)
    throw new Error('VERSION_CONFLICT: 新角色的预期版本必须为零')
  const id = command.id ?? randomUUID()
  if (command.id) {
    const current = store.get('role_versions', command.id, roleVersionSchema)
    assertNotBuiltin(current)
    assertNotArchived(store, current)
  }
  const configuration = resolveRoleConfiguration({ store, command, id })

  const profile = resolveRoleModel(store, command)
  const skills = command.skills ?? []
  new SkillStore(store).resolve(skills)

  const role: RoleVersion = {
    ...configuration,
    ...resolveRoleFeishu({ store, command, id }),
    id,
    version: command.expectedVersion + 1,
    name: command.name,
    responsibility: command.responsibility,
    ...(command.cli ? { cli: command.cli } : {}),
    model: profile?.model ?? command.model,
    modelProfileSnapshot: profile,
    permission: command.permission,
    skills,
    createdAt: new Date().toISOString(),
  }

  store.addRole(role)
  new RoleReadinessStore(store).register(role)
  return { id }
}

const resolveRoleModel = (
  store: WorkspaceStore,
  command: Extract<BusinessCommand, { type: 'role.save' }>,
) => {
  assertEnginePermission(command, command.cli)
  if (command.modelProfileId && command.modelProfileRef)
    throw new Error('MODEL_CONFIG_INVALID')

  // 新客户端提交表单中看到的确切版本；旧 ID 字段仅保留协议兼容。
  const reference =
    command.modelProfileRef ??
    (command.modelProfileId ? { id: command.modelProfileId } : null)

  const profile = reference
    ? new ProductStore(store).get(
        'model_profiles',
        reference,
        modelProfileSchema,
      )
    : null

  if (profile && profile.cli !== command.cli)
    throw new Error('CLI_MODEL_MISMATCH')
  // 模型名称属于具体 CLI；角色不指定默认 CLI 时也不能单独留下模型。
  if (!command.cli && command.model) throw new Error('MODEL_CONFIG_INVALID')

  return profile
}

export const assertProjectRequirement = (
  store: WorkspaceStore,
  command: Pick<Task, 'projectId' | 'requirementRef'>,
): void => {
  if (!command.requirementRef) return

  const requirement = new ProductStore(store).get(
    'requirement_versions',
    command.requirementRef,
    requirementVersionSchema,
  )

  if (requirement.projectId !== command.projectId)
    throw new Error('CROSS_PROJECT_REFERENCE')
}

export const createTask = (
  store: WorkspaceStore,
  command: Extract<BusinessCommand, { type: 'task.create' }>,
  attachments: Attachment[] = [],
) => {
  store.get('projects', command.projectId, projectSchema)
  const role = store.get('role_versions', command.roleId, roleVersionSchema)
  assertNotArchived(store, role)
  assertProjectRequirement(store, command)

  const task: Task = {
    id: randomUUID(),
    version: 1,
    projectId: command.projectId,
    roleId: command.roleId,
    title: command.title,
    goal: command.goal,
    acceptanceCriteria: command.acceptanceCriteria,
    requirementRef: command.requirementRef ?? null,
    engine: resolveTaskEngine(store, role, command.engine),
    ...(command.historySession
      ? { historySession: command.historySession }
      : {}),
    ...(attachments.length ? { attachments } : {}),
    status: 'ready',
    createdAt: new Date().toISOString(),
  }

  assertHistorySession(store, task)
  store.addTask(task)
  return { id: task.id }
}
