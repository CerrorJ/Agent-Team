/**
 * 0.20.1（提交 cbeedb6）实际建库后从 sqlite_schema 导出的物理结构，按原文固定。
 * 不得改为由当前迁移生成，否则无法发现历史结构与参考指纹之间的漂移。
 */
export const schema13Sql = `
CREATE TABLE acceptances (
      id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries(id),
      task_id TEXT NOT NULL REFERENCES tasks(id), data TEXT NOT NULL
    );
CREATE TABLE command_receipts (
      idempotency_key TEXT PRIMARY KEY, request_digest TEXT NOT NULL, response TEXT NOT NULL
    );
CREATE TABLE deliveries (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
      task_id TEXT NOT NULL REFERENCES tasks(id), data TEXT NOT NULL
    );
CREATE TABLE events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    occurred_at TEXT NOT NULL,
    type TEXT NOT NULL
  );
CREATE TABLE execution_segments (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
      pid INTEGER, started_at TEXT, ended_at TEXT, session_id TEXT,
      status TEXT NOT NULL DEFAULT 'launching'
    );
CREATE TABLE feishu_binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1), data TEXT NOT NULL);
CREATE TABLE feishu_messages(binding_version INTEGER NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id),
      sequence INTEGER NOT NULL, message_id TEXT, create_started_at TEXT, create_content TEXT,
      PRIMARY KEY(binding_version,task_id));
CREATE TABLE human_requests (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
      version INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL
    );
CREATE TABLE model_profiles (
      id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(id,version)
    );
CREATE TABLE notification_outbox (
      event_id TEXT PRIMARY KEY REFERENCES workspace_events(id), delivered INTEGER NOT NULL DEFAULT 0
    );
CREATE TABLE projects (
      id TEXT PRIMARY KEY, repository_path TEXT NOT NULL UNIQUE, data TEXT NOT NULL
    );
CREATE TABLE requirement_versions (
      id TEXT NOT NULL, version INTEGER NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL,
      PRIMARY KEY(id,version)
    );
CREATE TABLE role_feishu_messages (
      binding_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
      sequence INTEGER NOT NULL, message_id TEXT,
      create_started_at TEXT, create_content TEXT,
      PRIMARY KEY(binding_id,run_id)
    );
CREATE TABLE role_readiness (
      role_id TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL
    );
CREATE TABLE role_versions (
      id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(id, version)
    );
CREATE TABLE runs (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
      project_id TEXT NOT NULL REFERENCES projects(id), attempt INTEGER NOT NULL,
      role_id TEXT NOT NULL, role_version INTEGER NOT NULL,
      state TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
      UNIQUE(task_id, attempt), FOREIGN KEY(role_id, role_version) REFERENCES role_versions(id, version)
    );
CREATE TABLE skill_imports (id TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE skill_packages (id TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE skill_sources (id TEXT NOT NULL, version INTEGER NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(id,version));
CREATE TABLE tasks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      role_id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL
    );
CREATE TABLE team_versions (
      id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(id,version)
    );
CREATE TABLE workspace_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      aggregate_id TEXT NOT NULL, aggregate_version INTEGER NOT NULL,
      type TEXT NOT NULL, occurred_at TEXT NOT NULL, data TEXT NOT NULL
    );
CREATE INDEX activity_by_run ON workspace_events(aggregate_id,type,sequence);
CREATE UNIQUE INDEX one_active_run_per_task ON runs(task_id)
      WHERE state IN ('queued','preparing','running','stopping','waiting_input','waiting_approval');
CREATE UNIQUE INDEX one_pending_human_per_run ON human_requests(run_id) WHERE status='pending';
PRAGMA user_version=13;
`
