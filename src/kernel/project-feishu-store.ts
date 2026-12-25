import { stableUuid } from './stable-uuid.js'
import { z } from 'zod'
import type { WorkspaceStore } from './workspace-store.js'
import {
  roleVersionSchema,
  taskSchema,
  type Task,
} from './business-contracts.js'
import { RoleReadinessStore } from './role-readiness-store.js'
import { feishuBindingSchema } from './feishu-contracts.js'
import type { ProjectFeishuInput } from './project-feishu-contracts.js'

const routeSchema = z.object({
  projectId: z.string().uuid(),
  roleId: z.string().uuid(),
  bindingId: z.string().uuid(),
  version: z.number().int().positive(),
  scope: z.string().uuid(),
  chatId: feishuBindingSchema.shape.chatId,
  name: z.string().max(500),
})

export type ProjectRoute = z.infer<typeof routeSchema>
type Target = Pick<ProjectRoute, 'roleId' | 'bindingId'>
type Association = Extract<ProjectFeishuInput, { action: 'bind' | 'create' }>

const routeQuery = `SELECT project_id AS projectId,role_id AS roleId,binding_id AS bindingId,
    version,scope,chat_id AS chatId,name FROM project_feishu WHERE chat_id IS NOT NULL`

// 重新授权同一个应用时仍能找到原群的根消息，不根据同名项目或对话猜测。
const scopeId = (parts: string[]) => stableUuid(JSON.stringify(parts))

export class ProjectFeishuStore {
  constructor(readonly store: WorkspaceStore) {}
  routes(): ProjectRoute[] {
    return this.store.database
      .prepare(routeQuery)
      .all()
      .map((row) => routeSchema.parse(row))
  }
  route(projectId: string): ProjectRoute | undefined {
    const row = this.store.database
      .prepare(routeQuery + ' AND project_id=?')
      .get(projectId)

    return row ? routeSchema.parse(row) : undefined
  }
  version(projectId: string) {
    return Number(
      this.store.database
        .prepare('SELECT version FROM project_feishu WHERE project_id=?')
        .get(projectId)?.version ?? 0,
    )
  }
  check(projectId: string, version: number) {
    if (this.version(projectId) !== version) throw new Error('VERSION_CONFLICT')
  }
  bot(target: Target) {
    const role = this.store.get(
      'role_versions',
      target.roleId,
      roleVersionSchema,
    )

    const bot = role.feishuBinding
    if (
      !bot?.enabled ||
      bot.id !== target.bindingId ||
      new RoleReadinessStore(this.store).read(role).archivedAt
    )
      throw new Error('FEISHU_NOT_CONFIGURED')
    return bot
  }
  binding(route: ProjectRoute) {
    return {
      ...this.bot(route),
      chatId: route.chatId,
      id: route.scope,
      version: route.version,
    }
  }
  bind(input: Association, group: { chatId: string; name: string }) {
    this.check(input.projectId, input.version)
    const bot = this.bot(input)
    if (this.route(input.projectId)) throw new Error('VERSION_CONFLICT')
    if (this.routes().some((item) => item.chatId === group.chatId))
      throw new Error('FEISHU_GROUP_IN_USE')

    const scope = scopeId([
      input.projectId,
      bot.tenantKey,
      bot.appId,
      group.chatId,
    ])

    this.store.database
      .prepare(
        `INSERT INTO project_feishu(project_id,version,role_id,binding_id,scope,chat_id,name)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET version=excluded.version,
      role_id=excluded.role_id,binding_id=excluded.binding_id,scope=excluded.scope,chat_id=excluded.chat_id,name=excluded.name`,
      )
      .run(
        input.projectId,
        input.version + 1,
        input.roleId,
        input.bindingId,
        scope,
        group.chatId,
        group.name,
      )
  }
  unbind(route: ProjectRoute) {
    this.check(route.projectId, route.version)
    this.store.database
      .prepare(
        'UPDATE project_feishu SET version=version+1,chat_id=NULL WHERE project_id=?',
      )
      .run(route.projectId)
  }
  sync(route: ProjectRoute, taskIds: string[]) {
    this.store.transaction(() => {
      this.check(route.projectId, route.version)
      for (const id of taskIds) {
        const task = this.store.get('tasks', id, taskSchema)
        if (task.projectId !== route.projectId || !isConversation(task))
          throw new Error('VALIDATION_FAILED')
        this.select(route, task.id)
      }
    })
  }
  // 与新建对话同一事务；重试、子任务、试运行和关联之前的任务不会触发补发。
  onCreated(task: Task) {
    if (!isConversation(task)) return
    const route = this.route(task.projectId)
    if (route) this.select(route, task.id)
  }
  /** 话题里收到新消息后另发一张卡片回复它；原卡片停在上一轮的状态，按钮随之失效。 */
  startRound(route: ProjectRoute, taskId: string) {
    this.store.database
      .prepare('DELETE FROM project_cards WHERE scope=? AND task_id=?')
      .run(route.scope, taskId)
    this.select(route, taskId)
  }
  private select(route: ProjectRoute, id: string) {
    this.store.database
      .prepare(
        `INSERT INTO project_topics(scope,task_id,version) VALUES(?,?,?)
      ON CONFLICT(scope,task_id) DO UPDATE SET version=excluded.version,error=NULL`,
      )
      .run(route.scope, id, route.version)
  }
  topics(route: ProjectRoute) {
    return this.store.database
      .prepare(
        `SELECT t.task_id AS taskId,c.message_id AS messageId,c.thread_id AS threadId,c.app_link AS link,t.error
      FROM project_topics t LEFT JOIN project_cards c ON c.scope=t.scope AND c.task_id=t.task_id
      WHERE t.scope=? AND t.version=?`,
      )
      .all(route.scope, route.version)
  }
}

const isConversation = (task: Task) =>
  !task.parentTaskId && !task.archivedAt && task.purpose !== 'role_trial'
