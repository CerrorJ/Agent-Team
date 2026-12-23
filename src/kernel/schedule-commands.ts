import { randomUUID } from 'node:crypto'
import {
  projectSchema,
  roleVersionSchema,
  type BusinessCommand,
} from './business-contracts.js'
import { assertNotArchived } from './role-archive.js'
import { resolveTaskEngine } from './task-engine.js'
import { latestTeam, prepareRound } from './schedule-rounds.js'
import { requireOccurrence } from './schedule-rules.js'
import { ScheduleStore } from './schedule-store.js'
import type { Schedule, ScheduleCommand } from './schedule-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

type Save = Extract<ScheduleCommand, { type: 'schedule.save' }>

export const isScheduleCommand = (
  command: BusinessCommand,
): command is ScheduleCommand => command.type.startsWith('schedule.')

export const prepareScheduleCommand = (input: {
  store: WorkspaceStore
  command: ScheduleCommand
  dataDirectory: string
  /** 仅在对话中创建时由内核传入，不接受客户端填写。 */
  sourceTaskId?: string
}): (() => { id: string }) => {
  const { store, command, dataDirectory, sourceTaskId } = input
  switch (command.type) {
    case 'schedule.save':
      return () => saveSchedule(store, command, sourceTaskId)
    case 'schedule.setStatus':
      return () => setStatus(store, command)
    case 'schedule.delete':
      return () => {
        const schedule = current(store, command)
        new ScheduleStore(store).delete(schedule)
        return { id: schedule.id }
      }
    case 'schedule.run':
      return runNow(store, command.id, dataDirectory)
  }
}

const current = (
  store: WorkspaceStore,
  command: { id: string; expectedVersion: number },
): Schedule => {
  const schedule = new ScheduleStore(store).get(command.id)
  if (schedule.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT')
  return schedule
}

const saveSchedule = (
  store: WorkspaceStore,
  command: Save,
  sourceTaskId: string | undefined,
) => {
  assertTarget(store, command)
  const schedules = new ScheduleStore(store)
  const now = new Date()
  const { type: _type, id, expectedVersion, ...fields } = command
  if (!id) {
    if (expectedVersion !== 0) throw new Error('VERSION_CONFLICT')

    const created: Schedule = {
      ...fields,
      id: randomUUID(),
      version: 1,
      status: 'active',
      nextRunAt: requireOccurrence(fields.rule, now),
      lastRunAt: null,
      taskId: null,
      ...(sourceTaskId ? { sourceTaskId } : {}),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }

    schedules.add(created)
    return { id: created.id }
  }

  const previous = current(store, { id, expectedVersion })
  schedules.update({
    ...fields,
    ...editedTiming(previous, fields.rule, now),
    id,
    version: previous.version + 1,
    lastRunAt: previous.lastRunAt,
    taskId: sameConversation(previous, command) ? previous.taskId : null,
    ...(previous.sourceTaskId ? { sourceTaskId: previous.sourceTaskId } : {}),
    createdAt: previous.createdAt,
    updatedAt: now.toISOString(),
  })
  return { id }
}

/** 只改内容不挪动下一次时间；已执行过的一次性任务改了时间即重新生效。 */
const editedTiming = (
  previous: Schedule,
  rule: Schedule['rule'],
  now: Date,
): Pick<Schedule, 'status' | 'nextRunAt'> => {
  if (JSON.stringify(rule) === JSON.stringify(previous.rule))
    return { status: previous.status, nextRunAt: previous.nextRunAt }
  const nextRunAt = requireOccurrence(rule, now)
  return previous.status === 'paused'
    ? { status: 'paused', nextRunAt: null }
    : { status: 'active', nextRunAt }
}

/** 对话的项目、执行者和 CLI 不能中途更换；改了其中一项，下一轮另开对话。 */
const sameConversation = (previous: Schedule, next: Save): boolean =>
  previous.projectId === next.projectId &&
  JSON.stringify(previous.target) === JSON.stringify(next.target) &&
  JSON.stringify(previous.engine) === JSON.stringify(next.engine)

const assertTarget = (store: WorkspaceStore, command: Save): void => {
  store.get('projects', command.projectId, projectSchema)

  const roleId =
    command.target.type === 'role'
      ? command.target.roleId
      : latestTeam(store, command.target.teamId).coordinatorRoleId

  const role = store.get('role_versions', roleId, roleVersionSchema)
  assertNotArchived(store, role)
  resolveTaskEngine(store, role, command.engine)
}

const setStatus = (
  store: WorkspaceStore,
  command: Extract<ScheduleCommand, { type: 'schedule.setStatus' }>,
) => {
  const schedule = current(store, command)
  if (schedule.status === 'completed') throw new Error('SCHEDULE_TIME_PAST')
  if (schedule.status === command.status) return { id: schedule.id }
  const now = new Date()
  new ScheduleStore(store).update({
    ...schedule,
    version: schedule.version + 1,
    status: command.status,
    nextRunAt:
      command.status === 'active'
        ? requireOccurrence(schedule.rule, now)
        : null,
    updatedAt: now.toISOString(),
  })
  return { id: schedule.id }
}

/** 手动执行不改变下一次时间；无法开始时直接报给用户，不写失败记录。 */
const runNow = (
  store: WorkspaceStore,
  id: string,
  dataDirectory: string,
): (() => { id: string }) => {
  const schedules = new ScheduleStore(store)
  const schedule = schedules.get(id)
  const scheduledFor = new Date().toISOString()
  if (schedules.running().some((run) => run.scheduleId === id))
    throw new Error('RUN_ACTIVE')
  const start = prepareRound({ store, dataDirectory, schedule, scheduledFor })
  return () => {
    const round = start()
    schedules.record({
      scheduleId: id,
      scheduledFor,
      completedAt: null,
      status: 'running',
      code: null,
      ...round,
    })
    schedules.update({
      ...schedule,
      taskId: round.taskId,
      lastRunAt: scheduledFor,
    })
    return { id }
  }
}
