import { RequestProblem } from '../domain/run-tools.js'
import {
  roleVersionSchema,
  taskSchema,
  type RoleVersion,
  type Run,
} from './business-contracts.js'
import { teamVersionSchema } from './product-contracts.js'
import { ProductStore } from './product-store.js'
import { RoleReadinessStore } from './role-readiness-store.js'
import type { Schedule } from './schedule-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

type Assignment = Pick<Schedule, 'target' | 'engine'>
interface Candidate {
  keys: string[]
  assignment: Assignment
}

/** 未指明执行者时，由当前对话的角色或团队负责，并沿用这段对话选定的 CLI 与模型。 */
export const scheduleAssignment = (
  store: WorkspaceStore,
  run: Run,
  key: string | undefined,
): Assignment => {
  if (!key) return currentAssignment(store, run)
  const candidates = scheduleCandidates(store, run)
  const matches = candidates.filter((item) => item.keys.includes(key))
  if (matches.length === 1) return matches[0]!.assignment
  const names = [...new Set(candidates.map((item) => item.keys.at(-1)))]
  throw new RequestProblem(
    matches.length
      ? `有多个角色或团队都叫“${key}”，请让用户改名，或到定时任务页面指定。`
      : `没有名为“${key}”的角色或团队。可以选择：${names.join('、')}。`,
  )
}

const currentAssignment = (store: WorkspaceStore, run: Run): Assignment => {
  const task = store.get('tasks', run.taskId, taskSchema)
  return {
    target:
      task.collaboration && task.teamSnapshot
        ? { type: 'team', teamId: task.teamSnapshot.id }
        : { type: 'role', roleId: task.roleId },
    engine: task.engine ?? { cli: run.roleSnapshot.cli },
  }
}

const scheduleCandidates = (store: WorkspaceStore, run: Run): Candidate[] => {
  const roles = latest(store.list('role_versions', roleVersionSchema))
  const usable = roles.filter((role) => executable(store, role))

  // 没有默认 CLI 的角色跟随当前对话，与团队成员跟随主理人一致。
  const engineOf = (role: RoleVersion | undefined) =>
    role?.cli ? {} : { engine: { cli: run.roleSnapshot.cli } }

  return [
    ...usable.map((role) => ({
      keys: [role.id, ...(role.slug ? [role.slug] : []), role.name],
      assignment: {
        target: { type: 'role' as const, roleId: role.id },
        ...engineOf(role),
      },
    })),
    ...latest(
      new ProductStore(store).list('team_versions', teamVersionSchema),
    ).map((team) => ({
      keys: [team.id, team.name],
      assignment: {
        target: { type: 'team' as const, teamId: team.id },
        ...engineOf(roles.find((role) => role.id === team.coordinatorRoleId)),
      },
    })),
  ]
}

const latest = <T extends { id: string }>(versions: T[]): T[] => [
  ...new Map(versions.map((item) => [item.id, item])).values(),
]

const executable = (store: WorkspaceStore, role: RoleVersion): boolean => {
  const state = new RoleReadinessStore(store).read(role)
  return state.enabled && !state.archivedAt
}

export const targetName = (
  store: WorkspaceStore,
  { target }: Pick<Schedule, 'target'>,
): string =>
  target.type === 'role'
    ? store.get('role_versions', target.roleId, roleVersionSchema).name
    : new ProductStore(store).get(
        'team_versions',
        { id: target.teamId },
        teamVersionSchema,
      ).name
