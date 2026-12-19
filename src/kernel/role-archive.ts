import {
  roleVersionSchema,
  runSchema,
  type BusinessCommand,
  type RoleVersion,
} from './business-contracts.js'
import { teamVersionSchema } from './product-contracts.js'
import { ProductStore } from './product-store.js'
import { RoleReadinessStore } from './role-readiness-store.js'
import { assertNotBuiltin } from './builtin-roles.js'
import type { WorkspaceStore } from './workspace-store.js'

type ArchiveCommand = Extract<BusinessCommand, { type: 'role.archive' }>

export const isRoleArchiveCommand = (
  command: BusinessCommand,
): command is ArchiveCommand => command.type === 'role.archive'

/**
 * 归档即用户眼中的“删除”：角色从成员列表和执行者选择中消失，不能再执行或修改；
 * 历史 Run 保存的角色快照不受影响。内置执行者、团队成员和执行中的角色不能归档。
 */
export const prepareRoleArchive = (
  store: WorkspaceStore,
  command: ArchiveCommand,
): (() => { id: string }) => {
  return () => archiveRole(store, command)
}

const archiveRole = (store: WorkspaceStore, command: ArchiveCommand) => {
  const role = store.get('role_versions', command.roleId, roleVersionSchema)
  assertNotBuiltin(role)
  const readiness = new RoleReadinessStore(store)
  const state = readiness.read(role)
  if (state.archivedAt) throw new Error('ROLE_ARCHIVED')
  if (state.version !== command.expectedReadinessVersion)
    throw new Error('VERSION_CONFLICT')
  if (inLatestTeam(store, role.id)) throw new Error('ROLE_IN_TEAM')
  if (hasActiveRun(store, role.id)) throw new Error('ROLE_RUN_ACTIVE')
  const now = new Date().toISOString()
  readiness.save({
    ...state,
    version: state.version + 1,
    state: 'disabled',
    enabled: false,
    archivedAt: now,
    updatedAt: now,
  })
  return { id: role.id }
}

/** 已归档角色不能再保存、试运行、启用、被新任务或新团队引用。 */
export const assertNotArchived = (
  store: WorkspaceStore,
  role: RoleVersion,
): void => {
  if (new RoleReadinessStore(store).read(role).archivedAt)
    throw new Error('ROLE_ARCHIVED')
}

export const assertRoleIdNotArchived = (
  store: WorkspaceStore,
  roleId: string,
): void =>
  assertNotArchived(
    store,
    store.get('role_versions', roleId, roleVersionSchema),
  )

/** 只看每个团队的最新版本：旧版本只存在于历史计划快照中。 */
const inLatestTeam = (store: WorkspaceStore, roleId: string) => {
  const latest = new Map<string, { version: number; roles: string[] }>()
  for (const team of new ProductStore(store).list(
    'team_versions',
    teamVersionSchema,
  )) {
    if ((latest.get(team.id)?.version ?? 0) > team.version) continue
    latest.set(team.id, {
      version: team.version,
      roles: [...team.roleIds, team.coordinatorRoleId],
    })
  }
  return [...latest.values()].some((team) => team.roles.includes(roleId))
}

const hasActiveRun = (store: WorkspaceStore, roleId: string) =>
  store
    .list('runs', runSchema)
    .some(
      (run) =>
        run.roleSnapshot.id === roleId &&
        run.processState !== 'confirmed_ended',
    )
