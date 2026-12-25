import type { Run, Task } from './business-contracts.js'
import { publicError } from './public-errors.js'

type Template = 'blue' | 'orange' | 'green' | 'red' | 'grey'

const statuses: Record<Run['status'], [string, Template]> = {
  queued: ['排队中', 'blue'],
  preparing: ['正在准备', 'blue'],
  running: ['正在执行', 'blue'],
  waiting_input: ['等待你回答', 'orange'],
  waiting_approval: ['等待你决定', 'orange'],
  waiting_team: ['等待成员完成', 'blue'],
  stopping: ['正在停止', 'grey'],
  stopped: ['已停止', 'grey'],
  succeeded: ['已完成', 'green'],
  failed: ['执行失败', 'red'],
  cancelled: ['已取消', 'grey'],
  interrupted: ['已中断', 'grey'],
}

const taskStatuses: Record<Task['status'], string> = {
  ready: '尚未执行',
  in_progress: '进行中',
  in_review: '等待验收',
  done: '已完成',
}

/** 执行成功不等于已验收，两者都要看得到。 */
export const statusLabel = (task: Task, run: Run | undefined): string => {
  if (!run) return taskStatuses[task.status]
  const label = statuses[run.status][0]
  return run.status === 'succeeded' && task.status === 'in_review'
    ? `${label}，等待验收`
    : label
}

export const runStatusTemplate = (run: Run | undefined): Template =>
  run ? statuses[run.status][1] : 'blue'

export const canStopFromCard = (run: Run | undefined): run is Run =>
  !!run &&
  ['queued', 'preparing', 'running', 'waiting_team'].includes(run.status)

export const runFailure = (run: Run | undefined): string =>
  run?.failureCode ? publicError(new Error(run.failureCode)).message : ''

const count = (value: number): string => value.toLocaleString('en-US')

/** 与 Agent-Team 的任务卡片一致；用量超过窗口说明统计异常，宁可不展示。 */
export const runUsageLine = (run: Run | undefined): string => {
  const { totalTokens, contextUsedTokens, contextWindowTokens } =
    run?.usage ?? {}

  return [
    totalTokens ? `累计消耗 ${count(totalTokens)} tokens` : '',
    contextLine(contextUsedTokens, contextWindowTokens),
  ]
    .filter(Boolean)
    .join(' · ')
}

const contextLine = (used?: number, window?: number): string => {
  if (!used) return ''
  if (!window) return `当前上下文约 ${count(used)} tokens`
  if (used > window) return ''
  return `当前上下文 ${count(used)} / ${count(window)}（${String(Math.round((used / window) * 100))}%）`
}
