import type { DatabaseSync } from 'node:sqlite'

/** 解绑保留投递凭证和路由版本，原群重绑时可显式复用话题，旧卡片不能继续审批。 */
export const initializeProjectFeishuSchema = (database: DatabaseSync): void => {
  database.exec(`BEGIN IMMEDIATE;
    CREATE TABLE project_feishu (
      project_id TEXT PRIMARY KEY REFERENCES projects(id), version INTEGER NOT NULL,
      role_id TEXT NOT NULL, binding_id TEXT NOT NULL, scope TEXT NOT NULL,
      chat_id TEXT UNIQUE, name TEXT NOT NULL
    );
    CREATE TABLE project_topics (
      scope TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id),
      version INTEGER NOT NULL, error TEXT, retry_at INTEGER,
      PRIMARY KEY(scope, task_id)
    );
    CREATE TABLE project_cards (
      scope TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id),
      uuid TEXT UNIQUE NOT NULL, started INTEGER NOT NULL, content TEXT NOT NULL,
      message_id TEXT, thread_id TEXT, app_link TEXT, run_id TEXT, version INTEGER, sequence INTEGER,
      PRIMARY KEY(scope, task_id)
    );
    PRAGMA user_version=14;
    COMMIT;`)
}

export const dropProjectFeishuSchema =
  'DROP TABLE project_cards; DROP TABLE project_topics; DROP TABLE project_feishu;'
