import type { FeishuRestoreTarget } from './feishu-restore-contracts.js'
import { existedBefore } from './feishu-restore-impact.js'
import { FeishuStore } from './feishu-store.js'
import { ProjectFeishuStore } from './project-feishu-store.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 早于任何去重窗口；沿用现有“超期首发需人工核对”的判定，不会再次新建消息。 */
const EXPIRED = new Date(0).toISOString()

/**
 * 确认恢复投递时重设旧对象的投递基线，须在确认事件的同一事务内调用。
 * 恢复点之前的变化不再回放：有回执的消息只随之后的变化更新；缺回执的消息无法判断
 * 是否已在原时间线送达，一律不自动首发，避免生成新的投递 UUID。
 */
export const settleRestoredDelivery = (
  store: WorkspaceStore,
  target: FeishuRestoreTarget,
  until: number,
): void => {
  if (target.kind === 'workspace') settleWorkspace(store, until)
  else if (target.kind === 'role') settleRole(store, target.roleId, until)
  else settleProject(store, target.projectId, until)
}

const settleWorkspace = (store: WorkspaceStore, until: number): void => {
  const binding = new FeishuStore(store).binding()
  if (!binding) return
  store.database
    .prepare(
      `UPDATE feishu_messages SET sequence=MAX(sequence,?)
      WHERE binding_version=? AND ${existedBefore('task_id')}`,
    )
    .run(until, binding.version, until)
  // 任务以后仍可能产生新执行；届时由现有机制报告“待核对”，而不是静默丢失通知。
  store.database
    .prepare(
      `INSERT INTO feishu_messages(binding_version,task_id,sequence,create_started_at,create_content)
      SELECT ?,t.id,?,?,'' FROM tasks t WHERE ${existedBefore('t.id')}
      ON CONFLICT(binding_version,task_id) DO NOTHING`,
    )
    .run(binding.version, until, EXPIRED, until)
}

const settleRole = (
  store: WorkspaceStore,
  roleId: string,
  until: number,
): void => {
  store.database
    .prepare(
      `UPDATE role_feishu_messages SET sequence=MAX(sequence,?)
      WHERE message_id IS NOT NULL
        AND run_id IN (SELECT r.id FROM runs r WHERE r.role_id=? AND ${existedBefore('r.id')})`,
    )
    .run(until, roleId, until)
  // 备份内的 Run 均已结束，不会再有自身进展；封存游标，避免永远停在待核对错误。
  store.database
    .prepare(
      `INSERT INTO role_feishu_messages(binding_id,run_id,sequence,create_started_at,create_content)
      SELECT json_extract(r.data,'$.roleSnapshot.feishuBinding.id'),r.id,?,?,'' FROM runs r
      WHERE r.role_id=? AND json_type(r.data,'$.roleSnapshot.feishuBinding.id')='text'
        AND ${existedBefore('r.id')}
      ON CONFLICT(binding_id,run_id) DO UPDATE SET sequence=excluded.sequence
        WHERE message_id IS NULL`,
    )
    .run(Number.MAX_SAFE_INTEGER, EXPIRED, roleId, until)
}

const settleProject = (
  store: WorkspaceStore,
  projectId: string,
  until: number,
): void => {
  const route = new ProjectFeishuStore(store).route(projectId)
  if (!route) return
  store.database
    .prepare(
      `UPDATE project_cards SET sequence=MAX(COALESCE(sequence,0),?),version=?
      WHERE scope=? AND message_id IS NOT NULL AND ${existedBefore('task_id')}
        AND EXISTS(SELECT 1 FROM project_topics p JOIN tasks t ON t.id=project_cards.task_id
          WHERE p.scope=project_cards.scope AND p.version=?
            AND p.task_id=COALESCE(json_extract(t.data,'$.parentTaskId'),t.id))`,
    )
    .run(until, route.version, route.scope, until, route.version)
  // 话题停在待核对；所有者核对群内消息后可对该对话显式再次同步，由此明确承担重发。
  store.database
    .prepare(
      `UPDATE project_topics SET error='FEISHU_DELIVERY_UNCERTAIN',retry_at=NULL
      WHERE scope=? AND version=? AND EXISTS(
        SELECT 1 FROM tasks t LEFT JOIN project_cards c
          ON c.scope=project_topics.scope AND c.task_id=t.id
        WHERE COALESCE(json_extract(t.data,'$.parentTaskId'),t.id)=project_topics.task_id
          AND c.message_id IS NULL AND ${existedBefore('t.id')})`,
    )
    .run(route.scope, route.version, until)
}
