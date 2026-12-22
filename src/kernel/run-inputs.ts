import {
  acceptanceSchema,
  deliverySchema,
  runSchema,
  taskSchema,
  type Run,
} from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { runWorkspaceMode } from './run-workspace.js'

const inputContextLimit = 20_000

/** 排队时等待人工验收；转入准备时一次固定确切交付集合，之后不追随新的查询结果。 */
export const captureRunInputs = (store: WorkspaceStore, run: Run): string[] => {
  const task = store.get('tasks', run.taskId, taskSchema)
  const ids = new Set<string>()
  for (const id of task.dependencyTaskIds ?? []) {
    const delivery = acceptedTaskDelivery(store, run, id)
    for (const source of [...(delivery.inputDeliveryIds ?? []), delivery.id])
      ids.add(source)
  }
  if (ids.size > 12) throw new Error('TEAM_PLAN_INVALID')
  for (const id of ids) assertAcceptedInput(store, run, id)
  return [...ids]
}

const assertAcceptedInput = (
  store: WorkspaceStore,
  run: Run,
  id: string,
): void => {
  const delivery = store.get('deliveries', id, deliverySchema)
  const task = store.get('tasks', delivery.taskId, taskSchema)
  if (task.projectId !== run.projectId)
    throw new Error('DEPENDENCY_PROJECT_MISMATCH')
  if (
    !store
      .list('acceptances', acceptanceSchema)
      .some((item) => item.deliveryId === id && item.decision === 'accepted')
  )
    throw new Error('DEPENDENCY_NOT_ACCEPTED')
}

export const runInputPatches = (store: WorkspaceStore, run: Run): string[] =>
  (run.inputDeliveryIds ?? []).map((id) => {
    const delivery = store.get('deliveries', id, deliverySchema)
    return delivery.contributionDiff ?? delivery.diff
  })

/** 只截断交付正文；每项上游的标题、ID、版本与截断标注始终保留，总长不超过上限。 */
export const runInputContext = (store: WorkspaceStore, run: Run): string => {
  const items = (run.inputDeliveryIds ?? []).map((id) => {
    const delivery = store.get('deliveries', id, deliverySchema)
    const task = store.get('tasks', delivery.taskId, taskSchema)
    return {
      taskId: task.id,
      header: `\n已验收上游交付 ${id}（${task.title} / v${delivery.version}）：\n`,
      answer: delivery.answer,
    }
  })

  if (!items.length) return ''
  const full = items.map((item) => item.header + item.answer).join('\n')
  if (full.length <= inputContextLimit) return full

  const task = store.get('tasks', run.taskId, taskSchema)
  const direct = new Set(task.dependencyTaskIds ?? [])

  const note =
    runWorkspaceMode(run) === 'isolated'
      ? '\n部分上游说明已截断；代码贡献已应用到当前隔离目录。'
      : '\n部分上游说明已截断；上游改动已在当前项目目录中。'

  // 按最长标注预留，截断后的实际标注只会更短，总长因此不会越界。
  const reserved = items.reduce(
    (total, item) =>
      total +
      item.header.length +
      truncationMark(item.answer, item.answer.length).length +
      1,
    note.length,
  )

  const quotas = allocateQuotas(
    items.map((item) => ({
      length: item.answer.length,
      direct: direct.has(item.taskId),
    })),
    Math.max(0, inputContextLimit - reserved),
  )

  return (
    items
      .map((item, index) => item.header + clip(item.answer, quotas[index]!))
      .join('\n') + note
  )
}

/** 直接依赖先分配，余量再给间接上游；同级内短答复用不完的额度让给更长的答复。 */
const allocateQuotas = (
  items: { length: number; direct: boolean }[],
  budget: number,
): number[] => {
  const quotas = items.map(() => 0)
  let remaining = budget
  for (const direct of [true, false]) {
    const group = items
      .map((item, index) => ({ ...item, index }))
      .filter((item) => item.direct === direct)
      .sort((left, right) => left.length - right.length)

    group.forEach((item, position) => {
      const share = Math.floor(remaining / (group.length - position))
      const quota = Math.min(item.length, share)
      quotas[item.index] = quota
      remaining -= quota
    })
  }
  return quotas
}

const clip = (answer: string, quota: number): string => {
  if (answer.length <= quota) return answer
  // 不在代理对中间切开，避免提示末尾出现损坏的字符。
  const kept = answer.slice(0, quota).replace(/[\uD800-\uDBFF]$/, '')
  return kept + truncationMark(answer, kept.length)
}

const truncationMark = (answer: string, kept: number): string =>
  `\n[本项已截断：保留前 ${kept} / ${answer.length} 字符]`

const acceptedTaskDelivery = (store: WorkspaceStore, run: Run, id: string) => {
  const dependency = store.get('tasks', id, taskSchema)
  if (dependency.projectId !== run.projectId || dependency.status !== 'done')
    throw new Error('DEPENDENCY_NOT_ACCEPTED')

  const latest = store
    .list('runs', runSchema)
    .filter((item) => item.taskId === id)
    .at(-1)

  const delivery = store
    .list('deliveries', deliverySchema)
    .find((item) => item.runId === latest?.id)

  if (!delivery || latest?.status !== 'succeeded')
    throw new Error('DEPENDENCY_NOT_ACCEPTED')
  return delivery
}
