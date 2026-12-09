import type { SQLOutputValue } from 'node:sqlite'
import {
  acceptanceSchema,
  runSchema,
  taskSchema,
  type Run,
} from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import {
  taskTimelinePageSchema,
  taskTimelinePageSize,
  type TaskTimelineEvent,
  type TaskTimelineInput,
} from './task-timeline-contracts.js'

const timelineSql = `
  WITH selected_tasks AS (
    SELECT id FROM tasks WHERE id=? OR json_extract(data, '$.parentTaskId')=?
  ), aggregates AS (
    SELECT id, id AS task_id FROM selected_tasks
    UNION ALL SELECT id, task_id FROM runs WHERE task_id IN (SELECT id FROM selected_tasks)
    UNION ALL SELECT id, task_id FROM deliveries WHERE task_id IN (SELECT id FROM selected_tasks)
    UNION ALL SELECT id, task_id FROM acceptances WHERE task_id IN (SELECT id FROM selected_tasks)
  )
  SELECT e.sequence, e.aggregate_id, e.type, e.occurred_at, e.data, a.task_id
  FROM aggregates a INNER JOIN workspace_events e ON e.aggregate_id=a.id
  WHERE e.sequence<? AND e.type IN (
    'task.created','run.created','run.changed','run.activity','delivery.created','delivery.reviewed'
  )
  ORDER BY e.sequence DESC LIMIT ?
`

/** 仅投影可审计的状态与时间。数据库原始 JSON、工作目录、凭据和交付正文不跨 IPC。 */
export const taskTimelinePage = (
  store: WorkspaceStore,
  input: TaskTimelineInput,
) => {
  store.get('tasks', input.taskId, taskSchema)

  const rows = store.database
    .prepare(timelineSql)
    .all(
      input.taskId,
      input.taskId,
      input.before ?? Number.MAX_SAFE_INTEGER,
      taskTimelinePageSize + 1,
    )

  const events = rows
    .slice(0, taskTimelinePageSize)
    .map((row) => projectEvent(store, row))

  return taskTimelinePageSchema.parse({
    events,
    nextBefore:
      rows.length > taskTimelinePageSize ? events.at(-1)?.sequence : null,
  })
}

type TimelineBase = Pick<
  TaskTimelineEvent,
  'sequence' | 'taskId' | 'occurredAt'
>

const projectEvent = (
  store: WorkspaceStore,
  row: Record<string, SQLOutputValue>,
): TaskTimelineEvent => {
  const base = {
    sequence: Number(row.sequence),
    taskId: String(row.task_id),
    occurredAt: String(row.occurred_at),
  }

  switch (row.type) {
    case 'task.created':
      return { ...base, kind: 'task_created' }
    case 'delivery.created':
      return { ...base, kind: 'delivery' }
    case 'delivery.reviewed': {
      const review = acceptanceSchema
        .passthrough()
        .parse(JSON.parse(String(row.data)))

      return { ...base, kind: 'review', decision: review.decision }
    }
    case 'run.activity': {
      const run = store.get('runs', String(row.aggregate_id), runSchema)
      const { label } = JSON.parse(String(row.data)) as { label: string }

      return {
        ...base,
        ...actorOf(run),
        kind: 'activity',
        label: label.slice(0, 200),
      }
    }
    default:
      return runEvent(base, runSchema.parse(JSON.parse(String(row.data))))
  }
}

const runEvent = (base: TimelineBase, run: Run): TaskTimelineEvent => {
  if (
    run.status === 'preparing' &&
    run.processState === 'not_started' &&
    !run.continuation &&
    run.inputTree &&
    run.inputDeliveryIds?.length
  )
    return {
      ...base,
      ...actorOf(run),
      kind: 'inputs_applied',
      deliveryIds: run.inputDeliveryIds,
    }

  return {
    ...base,
    ...actorOf(run),
    kind: 'run_state',
    status: run.status,
    processState: run.processState,
  }
}

const actorOf = (run: Run) => ({
  runId: run.id,
  actor: { name: run.roleSnapshot.name, cli: run.roleSnapshot.cli },
})
