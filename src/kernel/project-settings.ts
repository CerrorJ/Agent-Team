import { randomUUID } from 'node:crypto'
import {
  projectSchema,
  type BusinessCommand,
  type Project,
} from './business-contracts.js'
import type { DirectoryIdentity } from './project-contracts.js'
import { ProductStore } from './product-store.js'
import { teamVersionSchema } from './product-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

type CreateCommand = Extract<BusinessCommand, { type: 'project.create' }>
type ConfigureCommand = Extract<BusinessCommand, { type: 'project.configure' }>

const assertTeam = (store: WorkspaceStore, teamId?: string | null): void => {
  if (teamId)
    new ProductStore(store).get(
      'team_versions',
      { id: teamId },
      teamVersionSchema,
    )
}

/** 在命令事务内创建全部配置，避免先建项目再配置导致半成品。 */
export const registerProject = (input: {
  store: WorkspaceStore
  command: CreateCommand
  inspected: {
    repositoryPath: string
    gitUrl: string
    gitAtRegistration: boolean
    directoryIdentity: DirectoryIdentity
  }
}): { id: string } => {
  const { store, command, inspected } = input

  assertTeam(store, command.defaultTeamId)
  const id = randomUUID()
  const { type: _type, ...fields } = command

  store.addProject(
    projectSchema.parse({
      ...fields,
      id,
      version: 1,
      repositoryPath: inspected.repositoryPath,
      gitUrl: inspected.gitUrl,
      gitAtRegistration: inspected.gitAtRegistration,
      directoryIdentity: inspected.directoryIdentity,
      createdAt: new Date().toISOString(),
    }),
  )
  return { id }
}

export const configureProject = (
  store: WorkspaceStore,
  command: ConfigureCommand,
): { id: string } =>
  replaceProject({
    store,
    projectId: command.projectId,
    expectedVersion: command.expectedVersion,
    changes: {
      name: command.name,
      goal: command.goal,
      description: command.description,
      defaultTeamId: command.defaultTeamId,
    },
    event: 'project.configured',
    validate: () => assertTeam(store, command.defaultTeamId),
  })

/** 项目更新统一采用 CAS；项目、事件、通知、幂等回执由调用方同一事务提交。 */
export const replaceProject = (input: {
  store: WorkspaceStore
  projectId: string
  expectedVersion: number
  changes: Partial<Project>
  event: string
  validate?: () => void
}): { id: string } => {
  const { store, expectedVersion } = input
  const project = store.get('projects', input.projectId, projectSchema)
  if (project.version !== expectedVersion) throw new Error('VERSION_CONFLICT')
  input.validate?.()

  const updated = projectSchema.parse({
    ...project,
    ...input.changes,
    version: project.version + 1,
  })

  const result = store.database
    .prepare(
      "UPDATE projects SET data=? WHERE id=? AND json_extract(data,'$.version')=?",
    )
    .run(JSON.stringify(updated), project.id, expectedVersion)

  if (result.changes !== 1) throw new Error('VERSION_CONFLICT')
  store.event(input.event, updated)
  return { id: project.id }
}
