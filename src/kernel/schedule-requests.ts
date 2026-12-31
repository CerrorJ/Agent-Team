import type { CliRunResult } from '../cli/types.js'
import { formatLocalDateTime } from '../core/local-time.js'
import { RequestProblem, SCHEDULE_TOOL } from '../domain/run-tools.js'
import type { ScheduleRule } from '../domain/schedule-rule.js'
import {
  parseScheduleRequest,
  type ScheduleAddition,
  type ScheduleRequest,
} from '../domain/schedule-request.js'
import type { Run } from './business-contracts.js'
import { publicError } from './public-errors.js'
import {
  continueRun,
  requestedTool,
  segmentSession,
} from './run-continuation.js'
import { isStorageFailure } from './run-recovery.js'
import { prepareScheduleCommand } from './schedule-commands.js'
import type { Schedule, ScheduleCommand } from './schedule-contracts.js'
import { ScheduleStore } from './schedule-store.js'
import { scheduleAssignment, targetName } from './schedule-targets.js'
import type { WorkspaceStore } from './workspace-store.js'

interface Context {
  store: WorkspaceStore
  run: Run
  dataDirectory: string
}

/** 返回的闭包在事务内写入并给出交回模型的说明；Git 检查在闭包之前完成。 */
type Prepared = () => string
type Handlers = {
  [A in ScheduleRequest['action']]: (
    context: Context,
    request: Extract<ScheduleRequest, { action: A }>,
  ) => Prepared
}

/**
 * 对话里管理定时任务：CLI 已确认结束后由内核代为写入，再把结果交回同一会话。
 * 不合规的请求只产生说明文字，由模型自行修正或如实告诉用户，不让整次执行失败。
 */
export const pauseForSchedule = (
  input: Context & { result: CliRunResult },
): boolean => {
  const { store, run, result } = input
  const call = requestedTool(run, result, SCHEDULE_TOOL)
  if (!call) return false
  const session = segmentSession(store, run, result)

  const resume = (notice: string) =>
    continueRun({
      store,
      run,
      session,
      prompt: `定时任务请求的处理结果：\n${notice}\n请据此继续；没有其他要处理的，就如实答复用户。ID 只用于后续操作，答复里不必写出。`,
    })

  try {
    const apply = prepareRequest(input, call.input)
    store.transaction(() => resume(apply()))
  } catch (error) {
    if (isStorageFailure(error) || isRunFailure(error)) throw error
    store.transaction(() => resume(refusal(error)))
  }
  return true
}

const isRunFailure = (error: unknown): boolean =>
  error instanceof Error && error.message === 'TOOL_ROUND_LIMIT'

const refusal = (error: unknown): string =>
  `没有执行：${error instanceof RequestProblem ? error.message : publicError(error).message}`

const prepareRequest = (context: Context, input: unknown): Prepared => {
  const parsed = parseScheduleRequest(input)
  if ('problem' in parsed) throw new RequestProblem(parsed.problem)

  const handler = handlers[parsed.request.action] as (
    context: Context,
    request: ScheduleRequest,
  ) => Prepared

  return handler(context, parsed.request)
}

const handlers: Handlers = {
  list: (context) => () => listNotice(context),
  add: (context, request) => {
    const save = prepareAddition(context, request)
    return () => `已创建定时任务：\n${describe(context, save())}`
  },
  addMany: (context, request) => {
    const saves = request.schedules.map((item) =>
      prepareAddition(context, item),
    )

    return () =>
      `已创建 ${saves.length} 个定时任务：\n${describeAll(
        context,
        saves.map((save) => save()),
      )}`
  },
  update: (context, request) => {
    const previous = findSchedule(context, request.id)

    const save = prepareSave(context, {
      ...contentOf(previous),
      ...(request.target
        ? {
            engine: undefined,
            ...scheduleAssignment(context.store, context.run, request.target),
          }
        : {}),
      ...(request.title ? { title: request.title } : {}),
      ...(request.prompt ? { prompt: request.prompt } : {}),
      ...(request.rule ? { rule: request.rule } : {}),
      id: previous.id,
      expectedVersion: previous.version,
    })

    return () => `已更新定时任务：\n${describe(context, save())}`
  },
  remove: (context, request) =>
    removal(context, [findSchedule(context, request.id)]),
  removeMany: (context, request) => {
    const known = new Map(
      projectSchedules(context).map((item) => [item.id, item]),
    )

    const ids = [...new Set(request.ids)]
    const missing = ids.filter((id) => !known.has(id))

    const remove = removal(
      context,
      ids.flatMap((id) => known.get(id) ?? []),
    )

    return () =>
      remove() + (missing.length ? `\n没有找到：${missing.join('、')}。` : '')
  },
  removeAll: (context) => removal(context, projectSchedules(context)),
  run: (context, request) => {
    const schedule = findSchedule(context, request.id)
    const start = prepare(context, { type: 'schedule.run', id: schedule.id })
    return () => {
      start()
      return `定时任务“${schedule.title}”已开始执行，结果在它自己的对话里。`
    }
  },
  pause: (context, request) => statusChange(context, request.id, 'paused'),
  resume: (context, request) => statusChange(context, request.id, 'active'),
  logs: (context, request) => () => logsNotice(context, request.id),
}

const prepare = (context: Context, command: ScheduleCommand) =>
  prepareScheduleCommand({
    store: context.store,
    dataDirectory: context.dataDirectory,
    command,
    sourceTaskId: context.run.taskId,
  })

const prepareSave = (
  context: Context,
  fields: Omit<Extract<ScheduleCommand, { type: 'schedule.save' }>, 'type'>,
): (() => Schedule) => {
  const save = prepare(context, { type: 'schedule.save', ...fields })
  return () => new ScheduleStore(context.store).get(save().id)
}

const prepareAddition = (context: Context, item: ScheduleAddition) =>
  prepareSave(context, {
    expectedVersion: 0,
    projectId: context.run.projectId,
    ...scheduleAssignment(context.store, context.run, item.target),
    title: item.title ?? defaultTitle(item.prompt),
    prompt: item.prompt,
    rule: item.rule,
  })

const defaultTitle = (prompt: string): string =>
  prompt.split('\n')[0]!.trim().slice(0, 40)

const contentOf = (schedule: Schedule) => {
  const { projectId, target, engine, title, prompt, rule } = schedule
  return { projectId, target, engine, title, prompt, rule }
}

const removal = (context: Context, schedules: Schedule[]): Prepared => {
  const removes = schedules.map(({ id, version }) =>
    prepare(context, {
      type: 'schedule.delete',
      id,
      expectedVersion: version,
    }),
  )

  return () => {
    removes.forEach((remove) => remove())
    return schedules.length
      ? `已删除 ${schedules.length} 个定时任务：${schedules.map((item) => item.title).join('、')}。已有的对话和执行记录保留。`
      : '没有可以删除的定时任务。'
  }
}

const statusChange = (
  context: Context,
  id: string,
  status: 'active' | 'paused',
): Prepared => {
  const schedule = findSchedule(context, id)

  const change = prepare(context, {
    type: 'schedule.setStatus',
    id: schedule.id,
    expectedVersion: schedule.version,
    status,
  })

  return () => {
    change()
    const next = new ScheduleStore(context.store).get(schedule.id)
    return `${status === 'paused' ? '已暂停' : '已恢复'}：\n${describe(context, next)}`
  }
}

/** 只管理当前对话所在项目的计划，不触及其他项目。 */
type QueryContext = Pick<Context, 'store' | 'run'>

const listNotice = (context: QueryContext) => {
  const schedules = projectSchedules(context)
  return schedules.length
    ? `当前项目共 ${schedules.length} 个定时任务：\n${describeAll(context, schedules)}`
    : '当前项目没有定时任务。'
}

const projectSchedules = ({ store, run }: QueryContext): Schedule[] =>
  new ScheduleStore(store)
    .list()
    .filter((schedule) => schedule.projectId === run.projectId)

const findSchedule = (context: QueryContext, id: string): Schedule => {
  const found = projectSchedules(context).find((item) => item.id === id)
  if (found) return found
  throw new RequestProblem(`没有找到定时任务 ${id}，请先用 list 核对 ID。`)
}

/** 只交回最近 10 条，避免运行记录占满上下文。 */
const logsNotice = (context: QueryContext, id: string | undefined): string => {
  const schedules = id ? [findSchedule(context, id)] : projectSchedules(context)
  const store = new ScheduleStore(context.store)

  const runs = schedules
    .flatMap((schedule) =>
      store.runs(schedule.id, 10).map((run) => ({ run, schedule })),
    )
    .sort((a, b) => b.run.startedAt.localeCompare(a.run.startedAt))
    .slice(0, 10)

  if (!runs.length) return '还没有运行记录。'
  return `最近 ${runs.length} 条运行记录：\n${runs
    .map(
      ({ run, schedule }) =>
        `- [${run.status}] ${schedule.title}，计划时间 ${localTime(run.scheduledFor)}${run.code ? `，原因 ${run.code}` : ''}`,
    )
    .join('\n')}`
}

const describeAll = (context: QueryContext, schedules: Schedule[]): string =>
  schedules.map((schedule) => describe(context, schedule)).join('\n')

const statusLabels = { active: '已启用', paused: '已暂停', completed: '已完成' }

const describe = (context: QueryContext, schedule: Schedule): string =>
  [
    `- ${schedule.title}（ID ${schedule.id}）`,
    `由 ${targetName(context.store, schedule)} 执行`,
    ruleText(schedule.rule),
    statusLabels[schedule.status],
    ...(schedule.nextRunAt ? [`下次 ${localTime(schedule.nextRunAt)}`] : []),
  ].join('，')

const ruleText = (rule: ScheduleRule): string => {
  if (rule.kind === 'once') return `一次性 ${localTime(rule.runAt)}`
  if (rule.kind === 'interval')
    return `每 ${Math.round(rule.everyMs / 60_000)} 分钟`
  return `Cron ${rule.expression}（${rule.timezone}）`
}

const localTime = (iso: string): string => formatLocalDateTime(new Date(iso))

/** 查询和原有续接共用同一组项目过滤与展示逻辑，不接受任何写请求。 */
export const scheduleQueryText = (
  store: WorkspaceStore,
  run: Run,
  query: import('./schedule-query-client.js').ScheduleQuery,
) => {
  const context = { store, run }
  if (query.action === 'logs') return logsNotice(context, query.id)
  return listNotice(context)
}
