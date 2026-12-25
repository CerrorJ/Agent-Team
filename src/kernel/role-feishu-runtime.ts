import { ProjectFeishuRuntime } from './project-feishu-runtime.js'
import { ProjectFeishuStore } from './project-feishu-store.js'
import type { WorkspaceStore } from './workspace-store.js'
import type { WorkspaceService } from './workspace-service.js'
import type { FeishuCredentialResolver } from './feishu-runtime.js'
import { feishuAppIdSchema, type FeishuBinding } from './feishu-contracts.js'
import type { FeishuTransportFactory } from './feishu-transport.js'
import { roleVersionSchema, runSchema } from './business-contracts.js'
import { RoleFeishuSession } from './role-feishu-session.js'
import { FeishuRestoreStore } from './feishu-restore-store.js'
import { RoleReadinessStore } from './role-readiness-store.js'
import { RoleFeishuStore } from './role-feishu-store.js'
import { feishuCredentialError } from './credential-contracts.js'

/** 与旧工作空间连接并存；每个应用的历史归属唯一，连接不自动启用执行角色。 */
export class RoleFeishuRuntime {
  private readonly sessions = new Map<
    string,
    { roleId: string; session: RoleFeishuSession }
  >()
  private readonly retiring = new Set<Promise<void>>()

  readonly projects: ProjectFeishuRuntime
  constructor(
    private readonly options: {
      store: WorkspaceStore
      service: WorkspaceService
      credentials?: FeishuCredentialResolver
      factory?: FeishuTransportFactory
    },
  ) {
    this.projects = new ProjectFeishuRuntime(
      new ProjectFeishuStore(options.store),
      (roleId, bot, restart) => this.projectSession(roleId, bot, restart),
      () => this.releaseUnused(),
      (appId) => this.sessions.get(appId.toLowerCase())?.session,
    )
  }

  private releaseUnused() {
    const routes = new ProjectFeishuStore(this.options.store).routes()
    for (const [key, entry] of this.sessions) {
      if (
        !entry.session.projectOnly ||
        routes.some((route) => route.roleId === entry.roleId)
      )
        continue
      this.sessions.delete(key)
      entry.session.close()
      this.retire(entry.session)
    }
  }

  private async projectSession(
    roleId: string,
    bot: FeishuBinding,
    restart: boolean,
  ) {
    if (!this.options.credentials) throw new Error('FEISHU_NOT_CONFIGURED')
    const previous = this.sessions.get(bot.appId.toLowerCase())?.session
    if (
      previous?.matches(bot) &&
      !restart &&
      previous.connectionState() !== 'failed'
    ) {
      await previous.ready()
      return previous
    }
    return this.connectApp(roleId, bot, previous?.projectOnly ?? true)
  }

  /**
   * 与 Agent-Team 一致，启动后机器人即在线，不必每次手动连接。
   * 恢复自备份且未经确认的关联保持断开；连接失败只反映在状态里，不影响启动。
   * 角色数据损坏时不连接，内核仍要能启动并给出诊断。
   */
  restore(): void {
    try {
      this.connectRoles()
    } catch {
      return
    }
    this.projects.restore()
  }

  private connectRoles(): void {
    const { store, credentials } = this.options
    const restored = new FeishuRestoreStore(store)

    const roles = new Map(
      store
        .list('role_versions', roleVersionSchema)
        .map((role) => [role.id, role]),
    )

    for (const role of credentials ? roles.values() : [])
      if (
        role.feishuBinding?.enabled &&
        !new RoleReadinessStore(store).read(role).archivedAt &&
        !restored.isPending({ kind: 'role', roleId: role.id })
      )
        void this.connect({
          roleId: role.id,
          expectedRoleVersion: role.version,
        }).catch(() => undefined)
  }

  async connect(input: {
    roleId: string
    expectedRoleVersion: number
  }): Promise<void> {
    const role = this.options.store.get(
      'role_versions',
      input.roleId,
      roleVersionSchema,
    )

    if (role.version !== input.expectedRoleVersion)
      throw new Error('VERSION_CONFLICT')
    if (!this.options.credentials) throw new Error('FEISHU_NOT_CONFIGURED')
    const bindings = this.pendingBindings(input.roleId)
    if (role.feishuBinding?.enabled)
      bindings.set(role.feishuBinding.appId.toLowerCase(), role.feishuBinding)
    if (!bindings.size) throw new Error('FEISHU_NOT_CONFIGURED')

    // 各应用独立结果；一个应用失败不撤销其他已连通渠道，也不改业务配置。
    const results = await Promise.allSettled(
      [...bindings.values()].map((binding) =>
        this.connectApp(input.roleId, binding),
      ),
    )

    const failures = results
      .filter((result) => result.status === 'rejected')
      .map((result) => feishuCredentialError(result.reason))

    // 需要用户核对的配置问题优先于可稍后重试的过载。
    const failure =
      failures.find((error) => error.message === 'FEISHU_NOT_CONFIGURED') ??
      failures[0]

    if (failure) throw failure
  }

  status(roleId: string) {
    const role = this.options.store.get(
      'role_versions',
      roleId,
      roleVersionSchema,
    )

    return {
      roleId,
      roleVersion: role.version,
      connections: [...this.sessions.values()]
        .filter((entry) => entry.roleId === roleId)
        .map((entry) => entry.session.status()),
    }
  }

  disconnect(roleId: string): void {
    for (const [appId, entry] of this.sessions) {
      if (entry.roleId !== roleId) continue
      entry.session.close()
      this.retire(entry.session)
      this.sessions.delete(appId)
    }
  }

  close(): void {
    for (const entry of this.sessions.values()) {
      entry.session.close()
      this.retire(entry.session)
    }
    this.sessions.clear()
  }

  async drain(): Promise<void> {
    await Promise.all(this.retiring)
  }

  private pendingBindings(roleId: string): Map<string, FeishuBinding> {
    const channel = new RoleFeishuStore(this.options.store)
    const bindings = new Map<string, FeishuBinding>()
    for (const run of this.options.store.list('runs', runSchema)) {
      const binding = run.roleSnapshot.feishuBinding
      if (
        run.roleSnapshot.id === roleId &&
        binding?.enabled &&
        run.purpose !== 'role_trial' &&
        (![
          'succeeded',
          'failed',
          'stopped',
          'cancelled',
          'interrupted',
        ].includes(run.status) ||
          channel.pending(binding).length > 0)
      )
        bindings.set(binding.appId.toLowerCase(), binding)
    }
    return bindings
  }

  private async connectApp(
    roleId: string,
    binding: FeishuBinding,
    projectOnly = false,
  ): Promise<RoleFeishuSession> {
    if (!feishuAppIdSchema.safeParse(binding.appId).success)
      throw new Error('FEISHU_NOT_CONFIGURED')
    const appKey = binding.appId.toLowerCase()
    const previous = this.sessions.get(appKey)
    previous?.session.close()

    const session = new RoleFeishuSession({
      ...this.options,
      binding,
      roleId,
      projectOnly,
      credentials: this.options.credentials!,
    })

    this.sessions.set(appKey, { roleId, session })
    await session.start(previous ? this.retire(previous.session) : undefined)
    return session
  }

  private retire(session: RoleFeishuSession): Promise<void> {
    const pending = session.drain().finally(() => {
      this.retiring.delete(pending)
    })

    this.retiring.add(pending)
    return pending
  }
}
