import type { RoleVersion } from './business-contracts.js'
import { roleReadinessSchema, type RoleReadiness } from './role-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

const readyState = (role: RoleVersion, version: number): RoleReadiness => ({
  roleId: role.id,
  roleVersion: role.version,
  version,
  state: 'ready',
  enabled: true,
  latestTrialRunId: null,
  failureCode: null,
  updatedAt: role.createdAt,
})

/** 角色保存即可用，只有用户手动停用或删除才不可执行；停用不随配置版本改变。 */
export class RoleReadinessStore {
  constructor(private readonly store: WorkspaceStore) {}

  read(role: RoleVersion): RoleReadiness {
    if (role.builtin) return readyState(role, 0)

    const row = this.store.database
      .prepare('SELECT data FROM role_readiness WHERE role_id=?')
      .get(role.id)

    if (!row) return readyState(role, 0)
    const value = roleReadinessSchema.parse(JSON.parse(String(row.data)))
    if (value.archivedAt) return value
    // 升级前未试运行或试运行失败的角色同样可用，不改写原记录。
    if (value.state !== 'disabled')
      return { ...readyState(role, value.version), updatedAt: value.updatedAt }
    return { ...value, roleVersion: role.version, enabled: false }
  }

  /** 保存或复制角色后登记当前版本，保留用户此前的停用决定。 */
  register(role: RoleVersion): void {
    const current = this.read(role)
    this.save({
      ...current,
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    })
  }

  save(value: RoleReadiness): void {
    const data = JSON.stringify(roleReadinessSchema.parse(value))
    if (value.version === 1)
      this.store.database
        .prepare(
          'INSERT INTO role_readiness(role_id,version,data) VALUES(?,?,?)',
        )
        .run(value.roleId, value.version, data)
    else {
      const result = this.store.database
        .prepare(
          'UPDATE role_readiness SET version=?,data=? WHERE role_id=? AND version=?',
        )
        .run(value.version, data, value.roleId, value.version - 1)

      if (result.changes !== 1) throw new Error('VERSION_CONFLICT')
    }
    this.store.event('role.readinessChanged', { ...value, id: value.roleId })
  }

  snapshot(roles: RoleVersion[]): RoleReadiness[] {
    const latest = new Map<string, RoleVersion>()
    for (const role of roles)
      if ((latest.get(role.id)?.version ?? 0) < role.version)
        latest.set(role.id, role)
    return [...latest.values()].map((role) => this.read(role))
  }
}
