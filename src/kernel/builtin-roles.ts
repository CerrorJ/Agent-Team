import { randomUUID } from 'node:crypto'
import {
  roleVersionSchema,
  type BusinessCommand,
  type RoleVersion,
} from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { discoverTool } from './tool-discovery.js'

type EnsureBuiltin = Extract<BusinessCommand, { type: 'role.ensureBuiltin' }>
type BuiltinCli = EnsureBuiltin['cli']

export const isBuiltinRoleCommand = (
  command: BusinessCommand,
): command is EnsureBuiltin => command.type === 'role.ensureBuiltin'

export const builtinNames: Record<BuiltinCli, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Google Antigravity',
}

/**
 * 内置执行者：每个 CLI 一位，配置固定、不可修改。就绪由“本机能找到 CLI”决定，
 * 执行前检查每次重新发现 CLI；登录状态与其他角色一样在预检中标记为未验证。
 */
export const prepareBuiltinRole = (
  store: WorkspaceStore,
  command: EnsureBuiltin,
): (() => { id: string }) => {
  // CLI 发现是只读文件系统检查，放在事务外；事务内再查一次，重复调用不会产生第二位。
  if (!findBuiltinRole(store, command.cli) && !discoverTool(command.cli))
    throw new Error('CLI_DISCOVERY')
  return () => ({
    id:
      findBuiltinRole(store, command.cli)?.id ??
      createBuiltinRole(store, command.cli),
  })
}

export const findBuiltinRole = (
  store: WorkspaceStore,
  cli: BuiltinCli,
): RoleVersion | undefined =>
  store
    .list('role_versions', roleVersionSchema)
    .find((role) => role.builtin === cli)

const createBuiltinRole = (store: WorkspaceStore, cli: BuiltinCli): string => {
  const role: RoleVersion = {
    id: randomUUID(),
    version: 1,
    name: builtinNames[cli],
    responsibility: '按对话中的要求完成工作，改动限定在本次执行的工作目录内。',
    builtin: cli,
    cli,
    model: '',
    modelProfileSnapshot: null,
    permission: 'workspace-write',
    skills: [],
    createdAt: new Date().toISOString(),
  }

  store.addRole(role)
  return role.id
}

/** 内置执行者的配置与启停都固定，只能复制成普通角色再修改。 */
export const assertNotBuiltin = (role: Pick<RoleVersion, 'builtin'>): void => {
  if (role.builtin) throw new Error('BUILTIN_ROLE_FIXED')
}
