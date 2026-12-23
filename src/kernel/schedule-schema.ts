import type { DatabaseSync } from 'node:sqlite'

/** v16 新增定时任务；同一计划时刻只允许一条记录，重启后也不会重复执行。 */
export const initializeScheduleSchema = (database: DatabaseSync): void => {
  database.exec(`BEGIN IMMEDIATE;
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      version INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE schedule_runs (
      id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id),
      scheduled_for TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
      UNIQUE(schedule_id, scheduled_for)
    );
    PRAGMA user_version=16;
    COMMIT;`)
}

export const dropScheduleSchema =
  'DROP TABLE schedule_runs; DROP TABLE schedules;'
