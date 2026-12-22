import { armTimeout } from './timeout.js'
import type { CliEvent, CliToolCall } from './types.js'

type ToolCallEvent = Extract<CliEvent, { type: 'tool_call' }>
type ToolEndEvent = Extract<CliEvent, { type: 'tool_end' }>

/** 工具已开始但始终没有完成回执；半成品参数不能当成有效请求交给所有者。 */
export const HUMAN_REQUEST_INCOMPLETE = 'HUMAN_REQUEST_INCOMPLETE'

const DEFAULT_CONFIRM_MS = 15_000

export interface StopToolGate {
  /** 工具开始；start 模式在此直接确认。 */
  started: (event: ToolCallEvent) => void
  /** 工具结束；completed 模式只在成功结束时确认。 */
  ended: (event: ToolEndEvent) => void
  /** 已确认、可以交给上层的调用；只认第一份。 */
  confirmed: () => CliToolCall | undefined
  /** 有停止工具开始后没有等到结束，且没有其他调用得到确认。 */
  incomplete: () => boolean
  dispose: () => void
}

/**
 * 决定何时因应用层工具终止本片段。
 *
 * completed 模式的取舍：等待回执让模型可以当场纠正被拒的参数，代价是终止晚几毫秒。
 * 实测 codex-cli 0.175.0 中回执比开始事件晚约 3～50ms，其间模型在等工具输出，不会产生
 * 新动作；同一批返回的 shell 调用排在回执之后才启动。因此回执一到就同步请求终止，
 * 不等后续事件。Windows 终止整棵进程树约需 1 秒，同批的 shell 仍可能在其间启动；这一
 * 窗口在开始事件处终止时同样存在，等待回执只使它延后上述几十毫秒，并不能消除它。
 * 回执迟迟不到时，不让未经批准的片段继续存活：超过上限即终止并报告请求未完成。
 */
export const createStopToolGate = (options: {
  toolNames: string[]
  confirmation: 'start' | 'completed'
  confirmMs?: number | undefined
  terminate: () => void
}): StopToolGate => {
  const pending = new Map<string, CliToolCall>()
  let accepted: CliToolCall | undefined
  let timer: NodeJS.Timeout | undefined

  const dispose = () => {
    clearTimeout(timer)
    timer = undefined
  }

  const accept = (call: CliToolCall) => {
    accepted = call
    dispose()
    options.terminate()
  }

  return {
    started: (event) => {
      if (accepted || !options.toolNames.includes(event.toolName)) return

      const call = {
        toolUseId: event.toolUseId,
        toolName: event.toolName,
        input: event.input,
      }

      if (options.confirmation === 'start') return accept(call)
      pending.set(call.toolUseId, call)
      timer ??= armTimeout(
        options.terminate,
        options.confirmMs ?? DEFAULT_CONFIRM_MS,
      )
    },
    ended: (event) => {
      const call = pending.get(event.toolUseId)
      if (!call || accepted) return
      pending.delete(event.toolUseId)
      if (!event.failed)
        // 完成事件携带的参数是 CLI 最终提交给工具的那一份，优先于开始时的快照。
        return accept({ ...call, input: event.input ?? call.input })
      if (pending.size === 0) dispose()
    },
    confirmed: () => accepted,
    incomplete: () => !accepted && pending.size > 0,
    dispose,
  }
}
