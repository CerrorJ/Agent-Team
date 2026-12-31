import type { DatabaseSync } from 'node:sqlite'
import { initializeProductSchema } from './product-schema.js'
import { initializeHumanSchema } from './human-schema.js'
import { initializeFeishuSchema } from './feishu-schema.js'
import { initializeSkillSchema } from './skill-schema.js'
import { initializeProjectFeishuSchema } from './project-feishu-schema.js'
import { initializeTeamSchema } from './team-schema.js'
import { initializeRoleFeishuSchema } from './role-feishu-schema.js'
import { initializeFeishuTopicSchema } from './feishu-topic-schema.js'
import { initializeScheduleSchema } from './schedule-schema.js'

/** M1 新增表与旧生命周期事件分离，迁移只新增，不改写 M0 历史。 */
const workspaceSchemaV2 = `
    PRAGMA foreign_keys=ON;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, repository_path TEXT NOT NULL UNIQUE, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS role_versions (
      id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(id, version)
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      role_id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
      project_id TEXT NOT NULL REFERENCES projects(id), attempt INTEGER NOT NULL,
      role_id TEXT NOT NULL, role_version INTEGER NOT NULL,
      state TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
      UNIQUE(task_id, attempt), FOREIGN KEY(role_id, role_version) REFERENCES role_versions(id, version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_task ON runs(task_id)
      WHERE state IN ('queued', 'preparing', 'running', 'stopping');
    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
      task_id TEXT NOT NULL REFERENCES tasks(id), data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS acceptances (
      id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries(id),
      task_id TEXT NOT NULL REFERENCES tasks(id), data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      aggregate_id TEXT NOT NULL, aggregate_version INTEGER NOT NULL,
      type TEXT NOT NULL, occurred_at TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS activity_by_run ON workspace_events(aggregate_id,type,sequence);
    CREATE TABLE IF NOT EXISTS command_receipts (
      idempotency_key TEXT PRIMARY KEY, request_digest TEXT NOT NULL, response TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_segments (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
      pid INTEGER, started_at TEXT, ended_at TEXT, session_id TEXT,
      status TEXT NOT NULL DEFAULT 'launching'
    );
    CREATE TABLE IF NOT EXISTS notification_outbox (
      event_id TEXT PRIMARY KEY REFERENCES workspace_events(id), delivered INTEGER NOT NULL DEFAULT 0
    );
    PRAGMA user_version=2;
    COMMIT;
`

interface SchemaMigration {
  version: number
  apply: (database: DatabaseSync) => void
}

/** JSON 契约门禁只升版本，不重写已有业务对象；旧内核遇到新字段必须拒绝打开。 */
const contractGate = (version: number): SchemaMigration => ({
  version,
  apply: (database) =>
    database.exec(
      `BEGIN IMMEDIATE; PRAGMA user_version=${String(version)}; COMMIT;`,
    ),
})

/**
 * 物理结构与受支持版本的唯一来源：建库、升级和备份参考结构都由它推导。
 * 已发布的迁移保持原语句，升版只在末尾追加，备份白名单随之更新。
 */
const migrations: readonly SchemaMigration[] = [
  { version: 2, apply: (database) => database.exec(workspaceSchemaV2) },
  { version: 3, apply: initializeProductSchema },
  // v4 固定团队依赖输入与贡献补丁的 JSON 契约，旧内核必须拒绝打开。
  contractGate(4),
  { version: 5, apply: initializeHumanSchema },
  { version: 6, apply: initializeFeishuSchema },
  { version: 7, apply: initializeSkillSchema },
  // v8 扩展角色 JSON 快照；旧内核严格解析不认识的新字段，因此必须拒绝回退读取。
  contractGate(8),
  // v9 允许新需求版本包含元数据；不补写历史需求、Run 或事件。
  contractGate(9),
  // v10 扩展项目及 Run JSON；历史行不补写配置或上下文。
  contractGate(10),
  // v11 扩展团队 JSON；保留既有团队及计划快照原文。
  contractGate(11),
  { version: 12, apply: initializeRoleFeishuSchema },
  // v13 扩展任务及 Run 的 JSON 输入快照，旧内核不得读取写入新字段的工作区。
  contractGate(13),
  { version: 14, apply: initializeProjectFeishuSchema },
  { version: 15, apply: initializeTeamSchema },
  { version: 16, apply: initializeScheduleSchema },
  // v17 扩展 Run、任务、人工请求与定时任务 JSON（应用工具、上下文整理、历史会话、产品方案）。
  contractGate(17),
  // v18 推理强度不再限于固定清单；旧内核会拒绝 CLI 新公布的档位。
  contractGate(18),
  { version: 19, apply: initializeFeishuTopicSchema },
  // v20 任务及 Run 的消息记录执行中插话的送达情况，旧内核会拒绝新字段。
  contractGate(20),
  // v21 角色、模型、任务和 Run 的 CLI 标识允许 agy，旧内核不能解析。
  contractGate(21),
  // 两条开发线曾共用 v20。合并后的数据还包括交接、附件和插话，请阻止旧内核写入。
  contractGate(22),
  // 原生权限策略固化在任务和 Run 上，旧内核不能静默降级。
  contractGate(23),
  // Claude 业务工具策略随任务与执行固定。
  contractGate(24),
]

export const workspaceSchemaVersions: readonly number[] = migrations.map(
  (migration) => migration.version,
)

/** target 仅供备份校验在内存中重建历史结构；业务库始终升级到最新。 */
export const initializeWorkspaceSchema = (
  database: DatabaseSync,
  target = Number.POSITIVE_INFINITY,
): void => {
  database.exec('PRAGMA foreign_keys=ON')

  const version = Number(
    database.prepare('PRAGMA user_version').get()?.user_version,
  )

  for (const migration of migrations)
    if (version < migration.version && migration.version <= target)
      migration.apply(database)
}
