export type ExecutionState =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'waiting_input'
  | 'waiting_approval'
  | 'waiting_team'
  | 'stopping'
  | 'stopped'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

const transitions: Record<ExecutionState, readonly ExecutionState[]> = {
  queued: ['preparing', 'cancelled', 'failed'],
  preparing: ['running', 'stopping', 'failed'],
  // 应用工具的结果由内核处理完就交回同一会话，期间不等待任何人。
  running: [
    'queued',
    'stopping',
    'waiting_input',
    'waiting_approval',
    'waiting_team',
    'succeeded',
    'failed',
  ],
  waiting_input: ['queued', 'stopped', 'failed'],
  // 产品方案由用户确认后即完成，不再回到 CLI。
  waiting_approval: ['queued', 'succeeded', 'stopped', 'failed'],
  waiting_team: ['queued', 'stopped', 'failed'],
  stopping: ['stopped', 'failed'],
  stopped: [],
  succeeded: [],
  failed: [],
  cancelled: [],
  interrupted: [],
}

/** 终态不能重置；恢复为中断是对账路径，不能冒充普通执行状态转换。 */
export const assertExecutionTransition = (
  from: ExecutionState,
  to: ExecutionState,
): void => {
  if (!transitions[from].includes(to))
    throw new Error(`INVALID_STATE: 不允许 ${from} → ${to}`)
}

export const isTerminalExecution = (state: ExecutionState): boolean =>
  transitions[state].length === 0

/** 只有“待确认”的执行可以对账；其余状态各有正常的停止与重试入口。 */
export const assertReconcilableExecution = (
  processState: 'not_started' | 'active' | 'confirmed_ended' | 'uncertain',
): void => {
  if (processState !== 'uncertain') throw new Error('RUN_NOT_UNCERTAIN')
}

export const assertRetryableExecution = (input: {
  state: ExecutionState
  processState: 'not_started' | 'active' | 'confirmed_ended' | 'uncertain'
}): void => {
  if (!isTerminalExecution(input.state))
    throw new Error('RUN_ACTIVE: 当前执行尚未结束')
  if (
    input.processState !== 'confirmed_ended' &&
    input.processState !== 'not_started'
  ) {
    throw new Error('STATE_UNCERTAIN: 必须先确认旧执行已停止')
  }
}
