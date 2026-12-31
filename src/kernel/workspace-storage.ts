import { existsSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { runSchema, taskSchema } from './business-contracts.js'
import {
  conversationTasks,
  conversationWorkspaces,
  workspaceReleasable,
} from './task-integration.js'
import type { WorkspaceStorage } from './integration-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 依赖目录可能有几十万个文件；到上限就停下并标明只统计了一部分。 */
const entryLimit = 200_000

/** 只读统计各对话隔离目录的占用，不跟随符号链接，也不修改任何内容。 */
export const inspectWorkspaceStorage = async (
  store: WorkspaceStore,
): Promise<WorkspaceStorage> => {
  const tasks = store.list('tasks', taskSchema)
  const runs = store.list('runs', runSchema)
  const items: WorkspaceStorage['items'] = []
  for (const root of tasks.filter((task) => !task.parentTaskId)) {
    const group = conversationTasks(tasks, root)
    const ids = new Set(group.map((task) => task.id))
    const own = runs.filter((run) => ids.has(run.taskId))

    const present = conversationWorkspaces(own, group).filter((run) =>
      existsSync(run.workDirectory),
    )

    if (!present.length) continue
    const size = await directorySize(present.map((run) => run.workDirectory))
    items.push({
      taskId: root.id,
      projectId: root.projectId,
      title: root.title,
      ...size,
      merged: isMerged(root, own.at(-1)?.id, store),
      releasable: workspaceReleasable(root, own),
      lastUsedAt:
        own.at(-1)?.endedAt ?? own.at(-1)?.createdAt ?? root.createdAt,
    })
  }
  return { items: items.sort((left, right) => right.bytes - left.bytes) }
}

/** 合并之后又执行过，就还有未合并的改动。 */
const isMerged = (
  root: ReturnType<typeof taskSchema.parse>,
  latestRunId: string | undefined,
  store: WorkspaceStore,
): boolean => {
  if (!root.integration) return false

  const row = store.database
    .prepare('SELECT run_id FROM deliveries WHERE id=?')
    .get(root.integration.deliveryId)

  return row?.run_id === latestRunId
}

const directorySize = async (
  roots: string[],
): Promise<{ bytes: number; partial: boolean }> => {
  const pending = [...roots]
  let bytes = 0
  let entries = 0
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    // 统计期间文件可能被删除，跳过即可。
    const children = await readdir(path, { withFileTypes: true }).catch(
      () => [],
    )

    for (const child of children) {
      if (++entries > entryLimit) return { bytes, partial: true }
      const target = join(path, child.name)
      if (child.isDirectory()) pending.push(target)
      else if (child.isFile())
        bytes += (await lstat(target).catch(() => undefined))?.size ?? 0
    }
  }
  return { bytes, partial: false }
}
