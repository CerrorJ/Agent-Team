import {
  roleVersionSchema,
  type BusinessCommand,
} from './business-contracts.js'
import { RoleReadinessStore } from './role-readiness-store.js'
import type { WorkspaceStore } from './workspace-store.js'
import { SkillStore } from './skill-store.js'
import { assertNotBuiltin } from './builtin-roles.js'
import { assertNotArchived } from './role-archive.js'

type RoleCommand = Extract<BusinessCommand, { type: 'role.setEnabled' }>

export const isRoleLifecycleCommand = (
  command: BusinessCommand,
): command is RoleCommand => command.type === 'role.setEnabled'

/** 角色保存即可用；启停只表达用户的决定，不再代表任何试运行结论。 */
export const setRoleEnabled = (
  store: WorkspaceStore,
  command: RoleCommand,
): { id: string } => {
  const role = store.get('role_versions', command.roleId, roleVersionSchema)
  if (role.version !== command.expectedRoleVersion)
    throw new Error('VERSION_CONFLICT')
  assertNotBuiltin(role)
  assertNotArchived(store, role)
  const readiness = new RoleReadinessStore(store)
  const state = readiness.read(role)
  if (state.version !== command.expectedReadinessVersion)
    throw new Error('VERSION_CONFLICT')
  if (command.enabled) new SkillStore(store).resolve(role.skills)
  readiness.save({
    ...state,
    version: state.version + 1,
    state: command.enabled ? 'ready' : 'disabled',
    enabled: command.enabled,
    updatedAt: new Date().toISOString(),
  })
  return { id: role.id }
}
