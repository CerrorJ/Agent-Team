import type { DatabaseSync } from 'node:sqlite'

/**
 * v19 记录飞书话题与对话的对应关系，同一话题始终续接同一对话。
 * 同时扩展项目（默认工作目录）与 Run（用量）JSON，旧内核不能读取。
 */
export const initializeFeishuTopicSchema = (database: DatabaseSync): void => {
  database.exec(`BEGIN IMMEDIATE;
    CREATE TABLE feishu_topics (
      chat_id TEXT NOT NULL, root_id TEXT NOT NULL, thread_id TEXT,
      task_id TEXT NOT NULL REFERENCES tasks(id), message_id TEXT NOT NULL,
      PRIMARY KEY(chat_id, root_id)
    );
    CREATE INDEX feishu_topic_by_task ON feishu_topics(task_id);
    PRAGMA user_version=19;
    COMMIT;`)
}

export const dropFeishuTopicSchema = 'DROP TABLE feishu_topics;'
