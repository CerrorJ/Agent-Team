import {
  classifyProviderError,
  extractProviderErrorDetails,
  type ProviderErrorDetails,
  type ProviderFailure,
} from '../core/provider-error.js'
import { backendEndpoint } from '../core/session-limit-tracker.js'
import { ProviderCliError } from './provider-attempts.js'
import {
  HUMAN_REQUEST_INCOMPLETE,
  type StopToolGate,
} from './stop-tool-gate.js'
import type {
  CliAdapter,
  CliEvent,
  CliRunStats,
  CliRunResult,
  CliToolCall,
} from './types.js'

/** 进程结束时的全部事实；由持有进程的一方收集，归并器只据此下结论。 */
export interface ProcessEnd {
  /** 终止端口的确认；没有请求过终止时为 true。 */
  stopped: boolean
  inputFailed: boolean
  outputOverflow: boolean
  timedOut: boolean
  aborted: boolean
  code: number | null
  stderr: string
}

type ResultEvent = Extract<CliEvent, { type: 'result' }>

// CLI 收尾时可能再包一层通用 429/执行失败，不能覆盖更具体的余额或额度原因。
const failurePriority = (failure: ProviderFailure): number => {
  if (failure.type === 'unknown') return 0
  const specific = !['rate_limit', 'service_unavailable'].includes(failure.type)
  return (specific ? 4 : 1) + (failure.code ? 1 : 0)
}

/** 结构化输出里提出的请求，随结果一起交给上层。 */
const incompleteOf = ({ incomplete }: ResultEvent) =>
  incomplete ? { incomplete } : {}

const requestsOf = (
  event: ResultEvent,
): Pick<CliRunResult, 'humanRequest' | 'teamDispatch' | 'appRequest'> => ({
  ...(event.humanRequest ? { humanRequest: event.humanRequest } : {}),
  ...(event.teamDispatch ? { teamDispatch: event.teamDispatch } : {}),
  ...(event.appRequest ? { appRequest: event.appRequest } : {}),
})

// 只返回调用标识与入参，去掉事件上的其他字段
const toToolCalls = (calls: Map<string, CliToolCall>): CliToolCall[] =>
  [...calls.values()].map((call) => ({
    toolUseId: call.toolUseId,
    toolName: call.toolName,
    input: call.input,
  }))

/**
 * 把统一事件归并成一次执行的结论，不关心事件来自一次性输出还是双向连接。
 * 同一段里可以出现多个 result（中途插话后会这样），以最后一个为准。
 */
export class RunCollector {
  private readonly accepted = new Map<string, CliToolCall>()
  private readonly rejected = new Map<string, CliToolCall>()
  private sessionId: string | undefined
  private answer: string | undefined
  private stats: CliRunResult['stats']
  private result: CliRunResult | undefined
  private failure: ProviderFailure | undefined
  private performedWork = false

  constructor(
    private readonly options: {
      adapter: CliAdapter
      gate: StopToolGate
      env: Record<string, string> | undefined
      sessionId: string | undefined
    },
  ) {
    this.sessionId = options.sessionId
  }

  accept(event: CliEvent): void {
    this.noteSession(event)
    switch (event.type) {
      case 'error':
        return this.noteFailure({ ...event.details, message: event.message })
      case 'tool_start':
        this.performedWork = true
        return
      case 'tool_call':
        this.performedWork = true
        this.accepted.set(event.toolUseId, event)
        return this.options.gate.started(event)
      case 'tool_end':
        return this.endTool(event)
      case 'stats':
        return this.noteStats(event.stats)
      case 'result':
        return this.takeResult(event)
    }
  }

  private noteSession(event: CliEvent): void {
    if ('sessionId' in event && event.sessionId)
      this.sessionId = event.sessionId
  }

  private noteStats(stats: CliRunStats): void {
    this.stats = stats
    if (this.result && !this.result.stats) this.result.stats = stats
  }

  /** 停止确认优先于一切结论，其余顺序决定同时成立时报告哪个原因。 */
  settle(end: ProcessEnd): CliRunResult {
    if (!end.stopped) throw new Error('STATE_UNCERTAIN')
    if (end.inputFailed) throw new Error('CLI_INPUT_FAILED')
    if (end.outputOverflow) throw new Error('CLI_OUTPUT_LIMIT')
    const call = this.options.gate.confirmed()
    if (call) return this.requestResult(call)
    const { displayName } = this.options.adapter
    if (end.timedOut) throw new Error(`${displayName} 执行超时`)
    if (end.aborted) throw new Error(`${displayName} 执行已取消`)
    this.assertSucceeded(end)
    return this.finalResult()
  }

  /** 应用层工具调用按 toolUseId 去重收集；失败时移入 rejected，两者分别随结果返回。 */
  private endTool(event: Extract<CliEvent, { type: 'tool_end' }>): void {
    this.options.gate.ended(event)
    const call = this.accepted.get(event.toolUseId)
    if (!event.failed || !call) return
    this.accepted.delete(event.toolUseId)
    this.rejected.set(event.toolUseId, call)
  }

  private takeResult(event: ResultEvent): void {
    this.performedWork = true
    // CLI 自己已从临时网络/限流错误恢复，后续成功结果不应被旧错误覆盖。
    if (this.failure?.retryable) this.failure = undefined
    if (event.stats) this.stats = event.stats
    const answer = event.incomplete ? event.answer : event.answer || this.answer
    if (answer === undefined) return
    this.answer = answer
    this.result = {
      answer,
      ...incompleteOf(event),
      ...requestsOf(event),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.stats ? { stats: this.stats } : {}),
    }
  }

  private classify(
    details: ProviderErrorDetails & { message: string },
  ): ProviderFailure {
    const { adapter, env } = this.options
    return classifyProviderError(details, backendEndpoint(adapter.id, env))
  }

  private noteFailure(details: ProviderErrorDetails & { message: string }) {
    const failure = this.classify(details)
    if (
      !this.failure ||
      failurePriority(failure) >= failurePriority(this.failure)
    )
      this.failure = failure
  }

  private requestResult(call: CliToolCall): CliRunResult {
    const completed = this.options.adapter.stopToolConfirmation === 'completed'
    return {
      answer: this.answer ?? '',
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      toolCalls: [call],
      ...(completed && this.rejected.size > 0
        ? { rejectedToolCalls: toToolCalls(this.rejected) }
        : {}),
    }
  }

  private assertSucceeded(end: ProcessEnd): void {
    this.noteDiagnostics(end)
    // 已识别的供应商错误（额度、鉴权、断线等）更能说明中断原因；其余情况明确报告
    // 请求未完成，既不发布半成品，也不当作正常结束。
    if (
      this.options.gate.incomplete() &&
      (!this.failure || this.failure.type === 'unknown')
    )
      throw new Error(HUMAN_REQUEST_INCOMPLETE)
    if (this.failure) throw this.providerError(this.failure)
    if (end.code === 0) return
    const stderr = end.stderr.trim()
    throw this.providerError(
      this.classify({
        ...extractProviderErrorDetails(stderr),
        message:
          stderr ||
          `${this.options.adapter.displayName} 退出，状态码 ${end.code}`,
      }),
    )
  }

  /** 正常退出且已有成功结果时，stderr 只作为诊断日志，不影响成功状态。 */
  private noteDiagnostics({ code, stderr }: ProcessEnd): void {
    const message = stderr.trim()
    if (!message || (code === 0 && this.result && !this.failure)) return

    const failure = this.classify({
      ...extractProviderErrorDetails(message),
      message,
    })

    if (
      !this.failure ||
      failurePriority(failure) > failurePriority(this.failure)
    )
      this.failure = failure
  }

  private providerError(failure: ProviderFailure): ProviderCliError {
    return new ProviderCliError(failure, this.sessionId, this.performedWork)
  }

  private finalResult(): CliRunResult {
    if (!this.result)
      throw new Error(`${this.options.adapter.displayName} 没有返回最终结果`)
    if (this.stats && !this.result.stats) this.result.stats = this.stats
    if (this.accepted.size > 0)
      this.result.toolCalls = toToolCalls(this.accepted)
    if (this.rejected.size > 0)
      this.result.rejectedToolCalls = toToolCalls(this.rejected)
    return this.result
  }
}
