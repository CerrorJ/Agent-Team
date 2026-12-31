import type { CliEvent } from '../cli/types.js'
import type { RunStep } from './live-cli-contracts.js'

/**
 * 执行中的工具步骤（读取文件、运行命令、修改文件……）只保存在内存里，
 * 供对话实时展示，执行结束即丢弃；事后核对使用活动记录里的一行摘要（见 activity-detail）。
 */
export interface LiveSteps {
  steps: RunStep[]
  omitted: number
}

export const stepLimit = 80
const detailLimit = 200

export const emptySteps = (): LiveSteps => ({ steps: [], omitted: 0 })

/** 只接收 tool_start / tool_end；其余事件原样返回，不影响原有的活动记录。 */
export const updateSteps = (current: LiveSteps, event: CliEvent): LiveSteps => {
  if (event.type === 'tool_start') return startStep(current, event)
  if (event.type === 'tool_end') return endStep(current, event)
  return current
}

const startStep = (
  current: LiveSteps,
  event: Extract<CliEvent, { type: 'tool_start' }>,
): LiveSteps => {
  const detail = event.detail?.trim().slice(0, detailLimit)

  const step: RunStep = {
    id: event.toolUseId.slice(0, 200),
    label: event.label.slice(0, 80),
    ...(detail ? { detail } : {}),
    state: 'running',
  }

  const steps = [...current.steps, step]
  // 超出上限时丢弃最早的步骤，并记下数量，界面据此提示“更早的 N 步未显示”。
  const overflow = Math.max(0, steps.length - stepLimit)
  return { steps: steps.slice(overflow), omitted: current.omitted + overflow }
}

const endStep = (
  current: LiveSteps,
  event: Extract<CliEvent, { type: 'tool_end' }>,
): LiveSteps => ({
  ...current,
  steps: current.steps.map((step) =>
    step.id === event.toolUseId
      ? { ...step, state: event.failed ? 'failed' : 'done' }
      : step,
  ),
})
