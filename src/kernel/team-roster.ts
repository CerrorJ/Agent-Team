import {
  roleVersionSchema,
  type RoleVersion,
  type Task,
} from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import type { TaskEngine } from './task-engine-contracts.js'
import { assertRoleCanExecute } from './role-execution-guard.js'
import { backendLimits } from './backend-limits.js'

export interface TeamMember {
  role: RoleVersion
  cli: TaskEngine['cli']
}

export const memberKey = (role: RoleVersion): string => role.slug ?? role.id

/** 团队名单以对话创建时的快照为准，成员配置取最新版本；不含主理人自己。 */
export const teamMembers = (
  store: WorkspaceStore,
  parent: Task,
): TeamMember[] => {
  // 主理人的 CLI 在建立对话时已固定，成员没有默认 CLI 时跟随它。
  const fallback = parent.engine!.cli
  return parent
    .teamSnapshot!.roleIds.filter((id) => id !== parent.roleId)
    .map((id) => {
      const role = store.get('role_versions', id, roleVersionSchema)
      return { role, cli: role.cli ?? fallback }
    })
}

type Target = (TeamMember & { replacedRoleId?: string }) | { refusal: string }

/** 目标成员的后端受限时由同组可用成员接替；都不可用则由主理人向用户说明。 */
export const dispatchTarget = (
  store: WorkspaceStore,
  parent: Task,
  key: string,
): Target => {
  const members = teamMembers(store, parent)

  const wanted = members.find(
    ({ role }) =>
      memberKey(role) === key || role.id === key || role.name === key,
  )

  if (!wanted)
    return { refusal: `团队名单中没有“${key}”，或不能把任务派给自己。` }
  const blocked = unavailable(store, wanted)
  if (!blocked) return wanted
  const [substitute] = availableSubstitutes(store, parent, wanted.role)
  if (substitute) return { ...substitute, replacedRoleId: wanted.role.id }
  return {
    refusal: `${wanted.role.name} 当前不能执行：${blocked}，同组也没有可接替的成员。`,
  }
}

export const availableSubstitutes = (
  store: WorkspaceStore,
  parent: Task,
  role: RoleVersion,
): TeamMember[] =>
  role.group
    ? teamMembers(store, parent).filter(
        (member) =>
          member.role.id !== role.id &&
          member.role.group === role.group &&
          !unavailable(store, member),
      )
    : []

const unavailable = (
  store: WorkspaceStore,
  { role, cli }: TeamMember,
): string | undefined => {
  try {
    assertRoleCanExecute(store, role.id)
  } catch {
    return '角色已停用、已删除或技能不可用'
  }
  return backendLimits.reason({
    cli,
    model: role.cli === cli ? role.model : '',
    modelProfileSnapshot: role.cli === cli ? role.modelProfileSnapshot : null,
  })
}
