import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { WorkspaceStore } from './workspace-store.js'
import {
  ProjectFeishuStore,
  type ProjectRoute,
} from './project-feishu-store.js'
import type { FeishuTransport } from './feishu-transport.js'
import { taskStatusCard } from './feishu-card.js'
import {
  projectSchema,
  runSchema,
  taskSchema,
  deliverySchema,
} from './business-contracts.js'
import { HumanStore } from './human-store.js'
import { FeishuRestoreStore } from './feishu-restore-store.js'

const notification = z.object({
  taskId: z.string().uuid(),
  rootId: z.string().uuid(),
  sequence: z.number().int(),
  rootMessage: z.string().nullable(),
  messageId: z.string().nullable(),
  content: z.string().nullable(),
  uuid: z.string().uuid().nullable(),
  started: z.number().nullable(),
})

type Pending = z.infer<typeof notification>
interface Context {
  store: WorkspaceStore
  route: ProjectRoute
  transport: FeishuTransport
}

// 每个顶层任务一张根卡，团队的每个子任务一张话题回复。仅投影最新执行，历史选择不逐条回放。
const nextCard = (store: WorkspaceStore, route: ProjectRoute) => {
  const row = store.database
    .prepare(
      `
    SELECT t.id taskId,p.task_id rootId,root.message_id rootMessage,
      c.message_id messageId,c.content,c.uuid,c.started,MAX(e.sequence) sequence
    FROM project_topics p JOIN tasks t ON COALESCE(json_extract(t.data,'$.parentTaskId'),t.id)=p.task_id
    JOIN tasks parent ON parent.id=p.task_id
    LEFT JOIN project_cards root ON root.task_id=p.task_id AND root.scope=p.scope
    LEFT JOIN project_cards c ON c.task_id=t.id AND c.scope=p.scope
    JOIN workspace_events e ON e.aggregate_id=t.id OR e.aggregate_id IN (SELECT id FROM runs WHERE task_id=t.id)
      OR e.aggregate_id IN (SELECT h.id FROM human_requests h JOIN runs r ON r.id=h.run_id WHERE r.task_id=t.id)
      OR e.aggregate_id IN (SELECT id FROM deliveries WHERE task_id=t.id)
    WHERE p.scope=? AND p.version=? AND (p.error IS NULL OR p.retry_at<=?) AND t.project_id=?
      AND json_extract(parent.data,'$.archivedAt') IS NULL
      AND (t.id=p.task_id OR root.message_id IS NOT NULL)
      AND e.type NOT IN ('run.activity','task.run_input_changed')
    GROUP BY t.id HAVING c.version IS NOT p.version OR MAX(e.sequence)>c.sequence
    ORDER BY sequence LIMIT 1`,
    )
    .get(route.scope, route.version, Date.now(), route.projectId)

  return row ? notification.parse(row) : undefined
}

const projection = ({ store, route }: Context, taskId: string) => {
  const task = store.get('tasks', taskId, taskSchema)
  const project = store.get('projects', route.projectId, projectSchema)

  const row = store.database
    .prepare(
      'SELECT id FROM runs WHERE task_id=? ORDER BY attempt DESC LIMIT 1',
    )
    .get(task.id)

  const run = row ? store.get('runs', String(row.id), runSchema) : undefined

  const request = run
    ? new HumanStore(store)
        .list()
        .filter((item) => item.runId === run.id)
        .at(-1)
    : undefined

  const result =
    run &&
    store.database
      .prepare('SELECT id FROM deliveries WHERE run_id=?')
      .get(run.id)

  const delivery = result
    ? store.get('deliveries', String(result.id), deliverySchema).answer
    : undefined

  const card = taskStatusCard({
    task,
    projectName: project.name,
    ...(run ? { run } : {}),
    ...(request ? { request } : {}),
    ...(delivery ? { delivery } : {}),
    bindingId: route.scope,
    bindingVersion: route.version,
  })

  return { content: JSON.stringify(card), runId: run?.id ?? null }
}

const publish = async (
  { store, route, transport }: Context,
  item: Pending,
  content: string,
) => {
  if (!transport.topics) throw new Error('FEISHU_NOT_CONFIGURED')
  if (item.started && Date.now() - item.started > 55 * 60 * 1000)
    throw new Error('FEISHU_DELIVERY_UNCERTAIN')
  const uuid = item.uuid ?? randomUUID()
  // 先固化首次请求。中途重启或断网后只能用原 UUID、原正文重试。
  store.database
    .prepare(
      `INSERT OR IGNORE INTO project_cards(scope,task_id,uuid,started,content)
   VALUES(?,?,?,?,?)`,
    )
    .run(route.scope, item.taskId, uuid, Date.now(), content)

  const result = await transport.topics.publish({
    uuid,
    chatId: route.chatId,
    content: item.content ?? content,
    ...(item.taskId !== item.rootId && item.rootMessage
      ? { root: item.rootMessage }
      : {}),
  })

  store.database
    .prepare(
      'UPDATE project_cards SET message_id=?,thread_id=?,app_link=? WHERE uuid=?',
    )
    .run(result.messageId, result.threadId, result.link ?? null, uuid)
  // 初次重试时状态可能已经变化，保留待更新游标。
  return item.content === null || item.content === content
}

const deliver = async (context: Context, item: Pending) => {
  const { store, route, transport } = context
  const { content, runId } = projection(context, item.taskId)
  if (item.messageId) {
    if (item.content !== content)
      await transport.update({ messageId: item.messageId, content })
  } else if (!(await publish(context, item, content))) return
  store.database
    .prepare(
      `UPDATE project_cards SET content=?,version=?,sequence=?,run_id=?
   WHERE scope=? AND task_id=?`,
    )
    .run(content, route.version, item.sequence, runId, route.scope, item.taskId)
}

export const flushProjectCard = async (context: Context) => {
  const { store, route } = context
  const target = { kind: 'project' as const, projectId: route.projectId }
  // 同一机器人的其他项目已连接时，恢复后未确认的路由也不能借用该连接投递。
  if (new FeishuRestoreStore(store).isPending(target)) return
  const channel = new ProjectFeishuStore(store)
  channel.check(route.projectId, route.version)
  const item = nextCard(store, route)
  if (!item) return
  try {
    await context.transport.topics?.verify(route.chatId)
    channel.check(route.projectId, route.version)
    channel.bot(route)
    if (context.transport.state() !== 'connected')
      throw new Error('FEISHU_NETWORK_FAILED')
    await deliver(context, item)
    store.database
      .prepare(
        'UPDATE project_topics SET error=NULL,retry_at=NULL WHERE scope=? AND task_id=? AND version=?',
      )
      .run(route.scope, item.rootId, route.version)
  } catch (error) {
    const code =
      error instanceof Error && error.message === 'FEISHU_DELIVERY_UNCERTAIN'
        ? error.message
        : 'FEISHU_NETWORK_FAILED'

    store.database
      .prepare(
        'UPDATE project_topics SET error=?,retry_at=? WHERE scope=? AND task_id=? AND version=?',
      )
      .run(
        code,
        code === 'FEISHU_NETWORK_FAILED' ? Date.now() + 30000 : null,
        route.scope,
        item.rootId,
        route.version,
      )
    throw new Error(code)
  }
}
