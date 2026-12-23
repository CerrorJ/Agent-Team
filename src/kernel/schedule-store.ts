import { randomUUID } from 'node:crypto'
import {
  scheduleRunSchema,
  scheduleSchema,
  type Schedule,
  type ScheduleRun,
} from './schedule-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 与 Agent-Team 的运行记录一致，每个定时任务只保留最近 100 条。 */
const keptRuns = 100
const snapshotRuns = 10

/** 定时任务与运行记录的持久化；写入须在调用方事务内进行。 */
export class ScheduleStore {
  constructor(private readonly store: WorkspaceStore) {}

  list(): Schedule[] {
    return this.store.database
      .prepare('SELECT data FROM schedules ORDER BY rowid')
      .all()
      .map((row) => scheduleSchema.parse(JSON.parse(String(row.data))))
  }

  get(id: string): Schedule {
    const row = this.store.database
      .prepare('SELECT data FROM schedules WHERE id=?')
      .get(id)

    if (!row) throw new Error('NOT_FOUND')
    return scheduleSchema.parse(JSON.parse(String(row.data)))
  }

  add(schedule: Schedule): void {
    this.store.database
      .prepare(
        'INSERT INTO schedules(id,project_id,version,data) VALUES(?,?,?,?)',
      )
      .run(
        schedule.id,
        schedule.projectId,
        schedule.version,
        JSON.stringify(scheduleSchema.parse(schedule)),
      )
    this.store.event('schedule.saved', schedule)
  }

  update(schedule: Schedule): void {
    this.store.database
      .prepare('UPDATE schedules SET project_id=?,version=?,data=? WHERE id=?')
      .run(
        schedule.projectId,
        schedule.version,
        JSON.stringify(scheduleSchema.parse(schedule)),
        schedule.id,
      )
    this.store.event('schedule.changed', schedule)
  }

  /** 只删除计划与它的记录；已经产生的对话和执行保留。 */
  delete(schedule: Schedule): void {
    const { database } = this.store
    database
      .prepare('DELETE FROM schedule_runs WHERE schedule_id=?')
      .run(schedule.id)
    database.prepare('DELETE FROM schedules WHERE id=?').run(schedule.id)
    this.store.event('schedule.deleted', schedule)
  }

  running(): ScheduleRun[] {
    return this.parseRuns(
      this.store.database
        .prepare("SELECT data FROM schedule_runs WHERE status='running'")
        .all(),
    )
  }

  runs(scheduleId: string, limit = keptRuns): ScheduleRun[] {
    return this.parseRuns(
      this.store.database
        .prepare(
          'SELECT data FROM schedule_runs WHERE schedule_id=? ORDER BY rowid DESC LIMIT ?',
        )
        .all(scheduleId, limit),
    )
  }

  /** 同一计划时刻已有记录时不再写入。 */
  record(input: Omit<ScheduleRun, 'id' | 'startedAt'>): void {
    const run = scheduleRunSchema.parse({
      ...input,
      id: randomUUID(),
      startedAt: new Date().toISOString(),
    })

    const { database } = this.store
    database
      .prepare(
        'INSERT OR IGNORE INTO schedule_runs(id,schedule_id,scheduled_for,status,data) VALUES(?,?,?,?,?)',
      )
      .run(
        run.id,
        run.scheduleId,
        run.scheduledFor,
        run.status,
        JSON.stringify(run),
      )
    database
      .prepare(
        'DELETE FROM schedule_runs WHERE schedule_id=? AND rowid NOT IN (SELECT rowid FROM schedule_runs WHERE schedule_id=? ORDER BY rowid DESC LIMIT ?)',
      )
      .run(run.scheduleId, run.scheduleId, keptRuns)
  }

  recorded(scheduleId: string, scheduledFor: string): boolean {
    return (
      this.store.database
        .prepare(
          'SELECT 1 FROM schedule_runs WHERE schedule_id=? AND scheduled_for=?',
        )
        .get(scheduleId, scheduledFor) !== undefined
    )
  }

  settle(run: ScheduleRun): void {
    this.store.database
      .prepare('UPDATE schedule_runs SET status=?,data=? WHERE id=?')
      .run(run.status, JSON.stringify(scheduleRunSchema.parse(run)), run.id)
  }

  snapshot(): { schedules: Schedule[]; scheduleRuns: ScheduleRun[] } {
    const schedules = this.list()
    return {
      schedules,
      scheduleRuns: schedules.flatMap((item) =>
        this.runs(item.id, snapshotRuns),
      ),
    }
  }

  private parseRuns(rows: Record<string, unknown>[]): ScheduleRun[] {
    return rows.map((row) =>
      scheduleRunSchema.parse(JSON.parse(String(row.data))),
    )
  }
}
