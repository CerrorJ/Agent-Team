import type { SQLInputValue } from 'node:sqlite'
import { roleVersionSchema } from './business-contracts.js'
import type {
  FeishuRestoreImpact,
  FeishuRestoreTarget,
} from './feishu-restore-contracts.js'
import { FeishuStore } from './feishu-store.js'
import { ProjectFeishuStore } from './project-feishu-store.js'
import type { WorkspaceStore } from './workspace-store.js'

/** version 只用于项目：解绑或重新关联会提升路由版本，旧确认要求随之失效。 */
export interface FeishuAssociation {
  target: FeishuRestoreTarget
  version: number | null
  name: string
  delivered: number
  missing: number
}

interface Scan {
  store: WorkspaceStore
  schema: number
  /** 只统计此事件序号之前已存在的对象，恢复后新建的对象不属于旧关联。 */
  until: number
}

/** 对象创建时必有同事务事件，据此区分备份内的旧对象与恢复后新建的对象。 */
export const existedBefore = (column: string): string =>
  `EXISTS(SELECT 1 FROM workspace_events old WHERE old.aggregate_id=${column} AND old.sequence<=?)`

/** 只读扫描，可直接用于尚未迁移的历史备份；旧版本没有的投影表按空处理。 */
export const feishuAssociations = (
  store: WorkspaceStore,
  until = Number.MAX_SAFE_INTEGER,
): FeishuAssociation[] => {
  const schema = Number(
    store.database.prepare('PRAGMA user_version').get()?.user_version,
  )

  const scan = { store, schema, until }
  return [
    ...workspaceAssociation(scan),
    ...(schema < 12 ? [] : roleAssociations(scan)),
    ...(schema < 14 ? [] : projectAssociations(scan)),
  ]
}

export const feishuRestoreImpact = (
  associations: FeishuAssociation[],
): FeishuRestoreImpact => {
  const total = (kind: FeishuRestoreTarget['kind']) =>
    associations.filter((item) => item.target.kind === kind).length

  return {
    requiresConfirmation: associations.length > 0,
    workspace: total('workspace') > 0,
    roles: total('role'),
    projects: total('project'),
    deliveredMessages: associations.reduce((n, item) => n + item.delivered, 0),
    missingReceipts: associations.reduce((n, item) => n + item.missing, 0),
  }
}

const counts = (scan: Scan, sql: string, values: SQLInputValue[]) => {
  const row = scan.store.database.prepare(sql).get(...values)
  const delivered = Number(row?.delivered)
  return { delivered, missing: Number(row?.total) - delivered }
}

// 项目关联过话题群后不再走私聊，与现有投递查询的归属规则一致。
const outsideProjects = (scan: Scan, column: string): string =>
  scan.schema < 14
    ? ''
    : `AND NOT EXISTS(SELECT 1 FROM project_feishu p WHERE p.project_id=${column})`

const workspaceAssociation = (scan: Scan): FeishuAssociation[] => {
  const binding = new FeishuStore(scan.store).binding()
  if (!binding?.enabled) return []

  const sql = `SELECT COUNT(*) AS total, COUNT(m.message_id) AS delivered
    FROM tasks t LEFT JOIN feishu_messages m ON m.task_id=t.id AND m.binding_version=?
    WHERE json_extract(t.data,'$.purpose') IS NOT 'role_trial'
      ${outsideProjects(scan, 't.project_id')}
      AND (CASE WHEN EXISTS(SELECT 1 FROM runs r WHERE r.task_id=t.id)
        THEN (SELECT json_type(r.data,'$.roleSnapshot.feishuBinding') FROM runs r
          WHERE r.task_id=t.id ORDER BY r.rowid DESC LIMIT 1)
        ELSE (SELECT json_type(v.data,'$.feishuBinding') FROM role_versions v
          WHERE v.id=t.role_id ORDER BY v.version DESC LIMIT 1) END) IS NULL
      AND ${existedBefore('t.id')}`

  return [
    {
      target: { kind: 'workspace' },
      version: null,
      name: binding.appId,
      ...counts(scan, sql, [binding.version, scan.until]),
    },
  ]
}

const roleAssociations = (scan: Scan): FeishuAssociation[] => {
  const latest = new Map(
    scan.store
      .list('role_versions', roleVersionSchema)
      .map((role) => [role.id, role]),
  )

  // 历史 Run 固定了当时的绑定；角色后来改绑或停用，旧绑定仍可能补投。
  const routed = new Set(
    scan.store.database
      .prepare(
        `SELECT DISTINCT role_id AS id FROM runs
      WHERE json_extract(data,'$.roleSnapshot.feishuBinding.enabled')=1
        AND json_extract(data,'$.purpose') IS NOT 'role_trial'`,
      )
      .all()
      .map((row) => String(row.id)),
  )

  const sql = `SELECT COUNT(*) AS total, COUNT(m.message_id) AS delivered
    FROM runs r LEFT JOIN role_feishu_messages m ON m.run_id=r.id
      AND m.binding_id=json_extract(r.data,'$.roleSnapshot.feishuBinding.id')
    WHERE r.role_id=? AND json_extract(r.data,'$.roleSnapshot.feishuBinding.enabled')=1
      AND json_extract(r.data,'$.purpose') IS NOT 'role_trial'
      ${outsideProjects(scan, 'r.project_id')}
      AND ${existedBefore('r.id')}`

  return [...latest.values()]
    .filter((role) => role.feishuBinding?.enabled || routed.has(role.id))
    .map((role) => ({
      target: { kind: 'role', roleId: role.id },
      version: null,
      name: role.name,
      ...counts(scan, sql, [role.id, scan.until]),
    }))
}

const projectAssociations = (scan: Scan): FeishuAssociation[] => {
  const sql = `SELECT COUNT(*) AS total, COUNT(c.message_id) AS delivered
    FROM project_topics p JOIN tasks root ON root.id=p.task_id
    JOIN tasks t ON COALESCE(json_extract(t.data,'$.parentTaskId'),t.id)=p.task_id
    LEFT JOIN project_cards c ON c.scope=p.scope AND c.task_id=t.id
    WHERE p.scope=? AND p.version=? AND json_extract(root.data,'$.archivedAt') IS NULL
      AND ${existedBefore('t.id')}`

  return new ProjectFeishuStore(scan.store).routes().map((route) => ({
    target: { kind: 'project', projectId: route.projectId },
    version: route.version,
    name: route.name,
    ...counts(scan, sql, [route.scope, route.version, scan.until]),
  }))
}
