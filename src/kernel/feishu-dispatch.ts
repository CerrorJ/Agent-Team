import { parseCliRequest, parseCommand } from '../core/command-parser.js'
import { discoverTool } from './tool-discovery.js'
import {
  projectSchema,
  roleVersionSchema,
  runSchema,
  taskSchema,
  type RoleVersion,
  type Run,
  type Task,
} from './business-contracts.js'
import type { FeishuBinding } from './feishu-contracts.js'
import type { FeishuMessage } from './feishu-messages.js'
import { FeishuRestoreStore } from './feishu-restore-store.js'
import { FeishuTopicStore } from './feishu-topic-store.js'
import {
  ProjectFeishuStore,
  type ProjectRoute,
} from './project-feishu-store.js'
import {
  latestTeam,
  prepareConversation,
  type ConversationDraft,
} from './schedule-rounds.js'
import { stableUuid } from './stable-uuid.js'
import type { WorkspaceService } from './workspace-service.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 不开始执行时回给用户的一句话。 */
export class DispatchNotice extends Error {}

const actor = { channel: 'feishu', identity: 'local-owner' } as const

interface DispatchContext {
  store: WorkspaceStore
  service: WorkspaceService
  binding: FeishuBinding
  roleId: string
  message: FeishuMessage
}

interface Place {
  role: RoleVersion
  /** 私聊没有项目，在默认工作目录执行。 */
  route?: ProjectRoute
}

export interface DispatchResult {
  taskId: string
  /** 话题群里上一轮的卡片，不再更新，交给会话收尾。 */
  previous?: { messageId: string; runId: string }
}

/**
 * 与 Agent-Team 一致：一个话题就是一段对话，发消息即执行，话题内追问续接同一会话。
 * 返回 undefined 表示消息不属于本连接负责的会话，不作回应。
 */
export const dispatchFeishuMessage = (
  context: DispatchContext,
): DispatchResult | undefined => {
  const { store, service, message, binding } = context
  const place = resolvePlace(context)
  if (!place) return undefined

  const key = (step: string) =>
    stableUuid(`${binding.appId}:${message.messageId}:${step}`)

  const receipt = { key: key('run'), command: { type: 'feishu.message' } }
  const taskId = new FeishuTopicStore(store).find(message)
  const request = readRequest(message, taskId !== undefined)
  if (request.compact) return compact(context, taskId, key('compact'))

  if (!place.route)
    service.command(
      { key: key('workspace'), command: { type: 'project.ensureDefault' } },
      actor,
    )
  return service.receive(receipt, (dataDirectory) => {
    const existing = taskId ? followUpTask(context, taskId, request) : undefined

    const start = prepareConversation({
      store,
      dataDirectory,
      draft: conversationDraft(store, place, request),
      existing,
    })

    return () => {
      const started = start()
      new FeishuTopicStore(store).save(message, started.taskId)
      const previous = place.route && card(store, place.route, started.taskId)
      if (place.route)
        new ProjectFeishuStore(store).startRound(place.route, started.taskId)
      return { taskId: started.taskId, ...(previous ? { previous } : {}) }
    }
  })
}

/** 群消息只由该群关联的机器人处理；恢复自备份的关联在确认前不接受派活。 */
const resolvePlace = (context: DispatchContext): Place | undefined => {
  const { store, message, binding, roleId } = context
  const restored = new FeishuRestoreStore(store)
  if (message.direct) {
    if (
      message.chatId !== binding.chatId ||
      restored.isPending({ kind: 'role', roleId })
    )
      return undefined
    const role = store.get('role_versions', roleId, roleVersionSchema)
    const current = role.feishuBinding
    // 所有者停用或改绑后，尚未关闭的旧连接不能再派活。
    return current?.enabled && current.appId === binding.appId
      ? { role }
      : undefined
  }
  const channel = new ProjectFeishuStore(store)
  const route = channel.routes().find((item) => item.chatId === message.chatId)
  if (
    !route ||
    channel.bot(route).appId !== binding.appId ||
    restored.isPending({ kind: 'project', projectId: route.projectId })
  )
    return undefined
  return {
    route,
    role: store.get('role_versions', route.roleId, roleVersionSchema),
  }
}

interface Request {
  text: string
  cli?: NonNullable<RoleVersion['cli']>
  compact?: boolean
}

const commandHelp =
  '可以直接写下要做的事，或用 /claude、/codex、/agy 指定执行引擎，/schedule 加需求创建定时任务，/compact 整理当前话题的上下文。其他设置请在拾线桌面操作。'

const readRequest = (message: FeishuMessage, followUp: boolean): Request => {
  if (!message.text)
    throw new DispatchNotice('目前只能处理文字消息，请用文字说明要做的事。')
  const chosen = parseCliRequest(message.text)
  if (chosen) {
    if (!chosen.prompt)
      throw new DispatchNotice(
        `请在 /${chosen.cliId} 后面写下任务，例如：/${chosen.cliId} 检查项目状态`,
      )
    return { text: chosen.prompt, cli: chosen.cliId }
  }
  const command = parseCommand(message.text)
  if (!command) return { text: message.text }
  if (command.name === 'compact' && followUp)
    return { text: message.text, compact: true }
  if (command.name === 'schedule' && command.request)
    return { text: `请创建一个定时任务。需求：${command.request}` }
  throw new DispatchNotice(commandHelp)
}

const compact = (
  { store, service }: DispatchContext,
  taskId: string | undefined,
  key: string,
): never => {
  const task = store.get('tasks', taskId ?? '', taskSchema)
  service.command(
    {
      key,
      command: {
        type: 'task.compact',
        taskId: task.id,
        expectedVersion: task.version,
      },
    },
    actor,
  )
  throw new DispatchNotice('已开始整理这个话题的上下文，完成后可以继续追问。')
}

const conversationDraft = (
  store: WorkspaceStore,
  { role, route }: Place,
  request: Request,
): ConversationDraft => {
  const project = store
    .list('projects', projectSchema)
    .find((item) => (route ? item.id === route.projectId : item.isDefault))!

  return {
    projectId: project.id,
    title: request.text.split('\n', 1)[0]!.trim().slice(0, 60),
    prompt: request.text.slice(0, 20_000),
    target: leadsTeam(store, role, project.defaultTeamId)
      ? { type: 'team', teamId: project.defaultTeamId! }
      : { type: 'role', roleId: role.id },
    ...conversationEngine(role, request.cli),
  }
}

/** 群机器人正好是项目默认团队的主理人时，由整个团队处理。 */
const leadsTeam = (
  store: WorkspaceStore,
  role: RoleVersion,
  teamId: string | null | undefined,
): boolean =>
  !!teamId && latestTeam(store, teamId).coordinatorRoleId === role.id

/** 飞书里没有选择引擎的界面；角色没有默认 CLI 时用本机已安装的，Claude 优先。 */
const conversationEngine = (
  role: RoleVersion,
  chosen: Request['cli'],
): Pick<ConversationDraft, 'engine'> => {
  if (!chosen && role.cli) return {}

  const cli =
    chosen ??
    (['claude', 'codex', 'agy'] as const).find((id) => discoverTool(id))

  if (!cli) throw new Error('CLI_DISCOVERY')
  return { engine: { cli } }
}

const busy: Run['status'][] = [
  'queued',
  'preparing',
  'running',
  'stopping',
  'waiting_team',
]

const followUpTask = (
  context: DispatchContext,
  taskId: string,
  request: Request,
): Task => {
  const { store } = context
  const task = store.get('tasks', taskId, taskSchema)
  if (task.archivedAt)
    throw new DispatchNotice('这个话题的对话已移除，请新开一个话题继续。')

  const run = store
    .list('runs', runSchema)
    .filter((item) => item.taskId === taskId)
    .at(-1)

  const reason = run && refusal(task, run, request)
  if (reason) throw new DispatchNotice(reason)
  // 没有填写澄清卡片而是直接发消息：作废原问题，按新消息继续。
  return run?.status === 'waiting_input' ? supersede(context, run) : task
}

const refusal = (task: Task, run: Run, request: Request): string => {
  if (busy.includes(run.status))
    return '当前会话还在执行，请等任务结束后再追问。'
  if (run.status === 'waiting_approval')
    return '上面的请求还在等你决定，请先在卡片里处理。'
  const cli = task.engine?.cli ?? run.roleSnapshot.cli
  return request.cli && request.cli !== cli
    ? `这个话题一直在用 ${cli}，想换引擎请新开一个话题。`
    : ''
}

const supersede = (
  { store, service, message }: DispatchContext,
  run: Run,
): Task => {
  service.command(
    {
      key: stableUuid(`${message.messageId}:supersede`),
      command: {
        type: 'run.stop',
        runId: run.id,
        expectedVersion: run.version,
      },
    },
    actor,
  )
  return store.get('tasks', run.taskId, taskSchema)
}

const card = (
  store: WorkspaceStore,
  route: ProjectRoute,
  taskId: string,
): DispatchResult['previous'] => {
  const row = store.database
    .prepare(
      `SELECT message_id,run_id FROM project_cards
    WHERE scope=? AND task_id=? AND message_id IS NOT NULL AND run_id IS NOT NULL`,
    )
    .get(route.scope, taskId)

  return row
    ? { messageId: String(row.message_id), runId: String(row.run_id) }
    : undefined
}
