import type { DatabaseSync } from 'node:sqlite'

/**
 * v15 扩展 Run 与任务 JSON（对话续接、引擎选择与自主协作），历史行保持原文。
 * 主理人等待成员时仍占用该对话，唯一索引随之包含 waiting_team。
 */
export const initializeTeamSchema = (database: DatabaseSync): void => {
  database.exec(`
    BEGIN IMMEDIATE;
    DROP INDEX one_active_run_per_task;
    CREATE UNIQUE INDEX one_active_run_per_task ON runs(task_id)
      WHERE state IN ('queued','preparing','running','stopping','waiting_input','waiting_approval','waiting_team');
    PRAGMA user_version=15;
    COMMIT;
  `)
}
