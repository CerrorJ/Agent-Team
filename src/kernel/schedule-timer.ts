import { isTerminalExecution } from '../domain/run-state.js'
import { runSchema, type Run } from './business-contracts.js'
import { publicError } from './public-errors.js'
import { isStorageFailure } from './run-recovery.js'
import { prepareRound } from './schedule-rounds.js'
import { nextOccurrence } from './schedule-rules.js'
import { ScheduleStore } from './schedule-store.js'
import type { Schedule, ScheduleRun } from './schedule-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

type Context = { store: WorkspaceStore; dataDirectory: string }

/** 错过的时间点不补跑，只留一条记录；尚未到点的计划保持原时间。 */
export const recoverSchedules = (
  store: WorkspaceStore,
  now = new Date(),
): void => {
  const schedules = new ScheduleStore(store)
  for (const schedule of schedules.list())
    if (isDue(schedule, now))
      store.transaction(() => skip(schedules, schedule, 'SCHEDULE_MISSED', now))
}

/** 随调度器每秒检查一次：先收尾已结束的一轮，再触发到点的计划。 */
export const advanceSchedules = (context: Context, now = new Date()): void => {
  const { store } = context
  const schedules = new ScheduleStore(store)
  for (const round of schedules.running()) settle(store, round, now)
  for (const schedule of schedules.list())
    if (isDue(schedule, now)) trigger(context, schedule, now)
}

const isDue = (schedule: Schedule, now: Date): boolean =>
  schedule.status === 'active' &&
  schedule.nextRunAt !== null &&
  Date.parse(schedule.nextRunAt) <= now.getTime()

const trigger = (context: Context, schedule: Schedule, now: Date): void => {
  const { store } = context
  const schedules = new ScheduleStore(store)
  const scheduledFor = schedule.nextRunAt!
  if (schedules.running().some((run) => run.scheduleId === schedule.id)) {
    store.transaction(() => skip(schedules, schedule, 'SCHEDULE_OVERLAP', now))
    return
  }
  try {
    const start = prepareRound({ ...context, schedule, scheduledFor })
    store.transaction(() => {
      const round = start()
      schedules.record({
        scheduleId: schedule.id,
        scheduledFor,
        completedAt: null,
        status: 'running',
        code: null,
        ...round,
      })
      // 下一次时间等本轮结束再算，长任务不会在自己身上反复排队。
      schedules.update({
        ...schedule,
        status: schedule.rule.kind === 'once' ? 'completed' : 'active',
        taskId: round.taskId,
        lastRunAt: scheduledFor,
        nextRunAt: null,
      })
    })
  } catch (error) {
    if (isStorageFailure(error)) throw error
    const { code } = publicError(error)
    store.transaction(() =>
      close(schedules, schedule, { status: 'failed', code, now }),
    )
  }
}

const skip = (
  schedules: ScheduleStore,
  schedule: Schedule,
  code: string,
  now: Date,
): void => close(schedules, schedule, { status: 'skipped', code, now })

/** 没能开始的一轮：记下原因并排到下一次。 */
const close = (
  schedules: ScheduleStore,
  schedule: Schedule,
  result: { status: 'failed' | 'skipped'; code: string; now: Date },
): void => {
  const { status, code, now } = result
  schedules.record({
    scheduleId: schedule.id,
    scheduledFor: schedule.nextRunAt!,
    completedAt: now.toISOString(),
    status,
    code,
    taskId: schedule.taskId,
    runId: null,
  })
  schedules.update({ ...schedule, ...rearm(schedule, now) })
}

/** 规则失效时暂停而不是反复报错，与 Agent-Team 一致。 */
const rearm = (
  schedule: Schedule,
  now: Date,
): Pick<Schedule, 'status' | 'nextRunAt'> => {
  if (schedule.rule.kind === 'once')
    return { status: 'completed', nextRunAt: null }
  try {
    const nextRunAt = nextOccurrence(schedule.rule, now)
    return { status: nextRunAt ? 'active' : 'paused', nextRunAt }
  } catch {
    return { status: 'paused', nextRunAt: null }
  }
}

const settle = (store: WorkspaceStore, round: ScheduleRun, now: Date): void => {
  const run = store.get('runs', round.runId!, runSchema)
  const uncertain = run.processState === 'uncertain'
  if (!uncertain && !isTerminalExecution(run.status)) return
  const schedules = new ScheduleStore(store)
  store.transaction(() => {
    schedules.settle({
      ...round,
      ...(uncertain
        ? { status: 'failed', code: 'STATE_UNCERTAIN' }
        : outcome(run)),
      completedAt: run.endedAt ?? now.toISOString(),
    })
    const schedule = schedules.get(round.scheduleId)
    const waiting = schedule.status === 'active' && !schedule.nextRunAt
    schedules.update({ ...schedule, ...(waiting ? rearm(schedule, now) : {}) })
  })
}

const outcome = (run: Run): Pick<ScheduleRun, 'status' | 'code'> =>
  run.status === 'succeeded'
    ? { status: 'succeeded', code: null }
    : {
        status: 'failed',
        code: run.failureCode ?? `RUN_${run.status.toUpperCase()}`,
      }
