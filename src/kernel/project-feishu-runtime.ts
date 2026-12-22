import { createHash } from 'node:crypto'
import { projectSchema } from './business-contracts.js'
import {
  ProjectFeishuStore,
  type ProjectRoute,
} from './project-feishu-store.js'
import type { RoleFeishuSession } from './role-feishu-session.js'
import type { FeishuBinding } from './feishu-contracts.js'
import { FeishuRestoreStore } from './feishu-restore-store.js'
import {
  projectFeishuStatusSchema,
  type ProjectFeishuInput,
} from './project-feishu-contracts.js'

type Association = Extract<ProjectFeishuInput, { action: 'bind' | 'create' }>

export class ProjectFeishuRuntime {
  private readonly changing = new Set<string>()
  constructor(
    private readonly channel: ProjectFeishuStore,
    private readonly session: (
      roleId: string,
      bot: FeishuBinding,
      restart: boolean,
    ) => Promise<RoleFeishuSession>,
    private readonly cleanup: () => void,
    private readonly lookup: (appId: string) => RoleFeishuSession | undefined,
  ) {}

  /** 恢复自备份且未经确认的关联保持断开；确认后再次调用即可连接。 */
  restore() {
    for (const route of this.channel.routes()) {
      if (this.unconfirmed(route.projectId)) continue
      void this.open(route, false).catch(() => undefined)
    }
  }

  async dispatch(input: ProjectFeishuInput) {
    const { projectId } = input
    const project = this.channel.store.get('projects', projectId, projectSchema)
    if (input.action !== 'status') {
      this.channel.check(projectId, input.version)
      if (this.changing.has(projectId)) throw new Error('VERSION_CONFLICT')
      this.changing.add(projectId)
      try {
        if (input.action === 'bind' || input.action === 'create')
          await this.associate(input, project.name)
        else await this.change(input)
      } finally {
        this.changing.delete(projectId)
        if (!this.changing.size) this.cleanup()
      }
    }
    const route = this.channel.route(projectId)
    return projectFeishuStatusSchema.parse({
      projectId,
      version: this.channel.version(projectId),
      group: route ? this.group(route) : null,
      topics: route ? this.channel.topics(route) : [],
    })
  }

  private async associate(input: Association, name: string) {
    if (this.channel.route(input.projectId)) throw new Error('VERSION_CONFLICT')
    const bot = this.channel.bot(input)
    const session = await this.session(input.roleId, bot, false)
    const transport = session.topicApi()

    const uuid = createHash('sha256')
      .update(`${input.projectId}:${input.version}:${bot.id}`)
      .digest('hex')
      .slice(0, 32)

    const chatId =
      input.action === 'create'
        ? await transport.create(name, uuid)
        : input.chatId

    const group = await transport.verify(chatId)
    this.channel.store.transaction(() => this.channel.bind(input, group))
  }

  private async change(
    input: Extract<
      ProjectFeishuInput,
      { action: 'sync' | 'unbind' | 'reconnect' }
    >,
  ) {
    const route = this.channel.route(input.projectId)
    if (!route) throw new Error('FEISHU_NOT_CONFIGURED')
    if (input.action === 'unbind') return this.channel.unbind(route)
    if (this.unconfirmed(input.projectId))
      throw new Error('FEISHU_RESTORE_UNCONFIRMED')
    if (input.action === 'sync') return this.channel.sync(route, input.taskIds)
    const session = await this.open(route, true)
    await session.topicApi().verify(route.chatId)
    this.channel.store.database
      .prepare(
        `UPDATE project_topics SET error=NULL
    WHERE scope=? AND version=? AND error='FEISHU_NETWORK_FAILED'`,
      )
      .run(route.scope, route.version)
  }

  private async open(route: ProjectRoute, restart: boolean) {
    return this.session(route.roleId, this.channel.bot(route), restart)
  }

  private unconfirmed(projectId: string): boolean {
    return new FeishuRestoreStore(this.channel.store).isPending({
      kind: 'project',
      projectId,
    })
  }

  private group(route: ProjectRoute) {
    const { chatId, name, roleId } = route
    if (this.unconfirmed(route.projectId))
      return {
        chatId,
        name,
        roleId,
        state: 'disconnected',
        error: 'FEISHU_RESTORE_UNCONFIRMED',
      }
    try {
      const bot = this.channel.bot(route)
      const session = this.lookup(bot.appId)
      const state = session?.connectionState() ?? 'disconnected'
      return {
        chatId,
        name,
        roleId,
        state,
        error: session?.connectionError() ?? null,
      }
    } catch {
      return {
        chatId,
        name,
        roleId,
        state: 'failed',
        error: 'FEISHU_NOT_CONFIGURED',
      }
    }
  }
}
