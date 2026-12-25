import type { FeishuMessage } from './feishu-messages.js'
import type { FeishuReplyTarget } from './feishu-transport.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 话题与对话的对应关系；从桌面发起、由机器人建立的话题沿用已有的投递记录。 */
export class FeishuTopicStore {
  constructor(private readonly store: WorkspaceStore) {}

  find(message: FeishuMessage): string | undefined {
    const { chatId, rootId, threadId } = message

    const row = this.store.database
      .prepare(
        `SELECT COALESCE(json_extract(t.data,'$.parentTaskId'),t.id) AS id FROM tasks t
      WHERE t.id IN (
        SELECT task_id FROM feishu_topics WHERE chat_id=? AND (root_id=? OR thread_id=?)
        UNION SELECT c.task_id FROM project_cards c JOIN project_feishu p ON p.scope=c.scope
          WHERE p.chat_id=? AND (c.message_id=? OR c.thread_id=?)
        UNION SELECT r.task_id FROM role_feishu_messages m JOIN runs r ON r.id=m.run_id
          WHERE m.message_id=?)
      ORDER BY t.rowid LIMIT 1`,
      )
      .get(chatId, rootId, threadId, chatId, rootId, threadId, rootId)

    return typeof row?.id === 'string' ? row.id : undefined
  }

  /** 由调用方提供事务，与建立或续接对话同时生效。 */
  save(message: FeishuMessage, taskId: string): void {
    this.store.database
      .prepare(
        `INSERT INTO feishu_topics(chat_id,root_id,thread_id,task_id,message_id)
      VALUES(?,?,?,?,?) ON CONFLICT(chat_id,root_id) DO UPDATE SET
      thread_id=COALESCE(excluded.thread_id,thread_id),task_id=excluded.task_id,
      message_id=excluded.message_id`,
      )
      .run(
        message.chatId,
        message.rootId,
        message.threadId,
        taskId,
        message.messageId,
      )
  }

  /** 结果回复到用户在这个会话里发的最近一条消息；不是从飞书发起的对话没有目标。 */
  replyTarget(chatId: string, taskId: string): FeishuReplyTarget | undefined {
    const row = this.store.database
      .prepare(
        `SELECT message_id,thread_id FROM feishu_topics
      WHERE chat_id=? AND task_id=? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(chatId, taskId)

    return row
      ? { messageId: String(row.message_id), inThread: row.thread_id !== null }
      : undefined
  }
}
