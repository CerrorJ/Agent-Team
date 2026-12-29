import type { RunLiveInput } from './run-live-input.js'

export interface ActiveRun {
  controller: AbortController
  ownerOpenId: string
  ownerUnionId?: string | undefined
  /** 执行中补充消息的入口；缺省表示这次执行不接收。 */
  liveInput?: RunLiveInput
  cancelMode?: 'stop' | 'close'
}

/** 撤销登记并结束补充入口；会话可能已登记了新的执行，只撤销自己的。 */
export const endActiveRun = (
  activeRuns: Map<string, ActiveRun>,
  sessionId: string,
  run: ActiveRun,
): void => {
  run.liveInput?.close()
  if (activeRuns.get(sessionId) === run) activeRuns.delete(sessionId)
}

export type AbortTaskOutcome =
  'stopped' | 'already_stopping' | 'not_found' | 'forbidden'

//activeRuns 当前运行的任务清单：sessionsId 找具体任务，ownerOpenId谁有操作权限
export const requestTaskAbort = (
  activeRuns: Map<string, ActiveRun>,
  sessionId: string,
  operatorOpenId: string,
): AbortTaskOutcome => {
  const active = activeRuns.get(sessionId)
  // 任务不存在
  if (!active) return 'not_found'
  if (!operatorOpenId) return 'forbidden'
  // 已经取消
  if (active.controller.signal.aborted) return 'already_stopping'
  // cancelMode 分两种结束方式：卡片停止和命令/close
  active.cancelMode = 'stop'
  active.controller.abort()
  return 'stopped'
}
