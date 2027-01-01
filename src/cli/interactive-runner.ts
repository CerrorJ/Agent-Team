import { readBoundedLines } from './bounded-lines.js'
import { cliEnvironment } from './execution-environment.js'
import {
  WorkNotStartedError,
  type InteractiveConnection,
  type InteractivePlan,
  type OpenRequest,
} from './interactive.js'
import { cliModelOptions } from './model-options.js'
import { runWithProviderRetry, totalTimeoutMs } from './provider-attempts.js'
import { RunCollector } from './run-collector.js'
import { stopCli, type RunCliOptions } from './runner.js'
import { spawnCli } from './spawn-cli.js'
import { createStopToolGate, type StopToolGate } from './stop-tool-gate.js'
import { armTimeout } from './timeout.js'
import type { CliEvent, CliRunResult } from './types.js'

export interface InteractiveLimits {
  /** 请求中断后等待工作停下的上限，超过即直接终止进程树。 */
  interruptMs: number
  /** 工作完成并关闭输入后等待进程自行退出的上限。 */
  exitMs: number
}

const defaultLimits: InteractiveLimits = { interruptMs: 3_000, exitMs: 10_000 }

const maxOutputBytes = 512 * 1024 * 1024

/**
 * 双向执行：每段仍是一个独立进程，段结束即退出，进程证据与停止确认和一次性执行相同。
 * 首条消息确定没有送出时抛 WorkNotStartedError，由调用方决定是否改用一次性执行。
 */
export const runInteractive = (
  options: RunCliOptions,
  plan: InteractivePlan,
  limits: Partial<InteractiveLimits> = {},
): Promise<CliRunResult> =>
  runWithProviderRetry(options, (attempt) =>
    new InteractiveSegment(attempt, plan, {
      ...defaultLimits,
      ...limits,
    }).run(),
  )

const within = async (work: Promise<unknown>, ms: number): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    work,
    new Promise<void>((resolve) => (timer = armTimeout(resolve, ms))),
  ])
  clearTimeout(timer)
}

class InteractiveSegment {
  private readonly lifetime = new AbortController()
  private readonly child
  private readonly connection: InteractiveConnection
  private readonly gate: StopToolGate
  private readonly collector: RunCollector
  private readonly timers: (NodeJS.Timeout | undefined)[] = []
  private opened: Promise<void> = Promise.resolve()
  private termination: Promise<boolean> | undefined
  private notStarted: WorkNotStartedError | undefined
  private readonly request: OpenRequest
  private phase: 'opening' | 'working' | 'draining' | 'finished' = 'opening'
  private exited = false
  private inputFailed = false
  private outputOverflow = false
  private timedOut = false

  constructor(
    private readonly options: RunCliOptions,
    plan: InteractivePlan,
    private readonly limits: InteractiveLimits,
  ) {
    const { adapter, env, environment, cwd, sessionId } = options
    this.request = {
      prompt: options.prompt,
      images: options.images,
      cwd,
      ...(sessionId ? { sessionId } : {}),
      ...cliModelOptions(adapter.id, env),
    }
    const args = [...plan.args, ...(plan.sessionArgs?.(this.request) ?? [])]
    this.child = spawnCli(adapter.command, args, {
      cwd,
      env: { ...cliEnvironment(environment), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.connection = plan.connect(
      {
        observe: options.observe,
        askQuestions: options.askQuestions,
        approve: options.approve,
        signal: this.lifetime.signal,
        write: (line) => this.write(line),
        emit: (event) => this.emit(event),
        finished: (how) => this.finished(how),
        drain: () => this.drain(),
      },
      env,
    )
    this.gate = createStopToolGate({
      toolNames: options.stopToolNames ?? [],
      confirmation: adapter.stopToolConfirmation ?? 'start',
      confirmMs: options.stopToolConfirmMs,
      // 与一次性执行相同：人工请求完成后立即结束进程，不再给模型继续动作的机会。
      terminate: () => this.terminate({ interrupt: false }),
    })
    this.collector = new RunCollector({
      adapter,
      gate: this.gate,
      env,
      sessionId,
    })
  }

  run(): Promise<CliRunResult> {
    return new Promise((resolve, reject) => {
      this.child.once('error', (error) => this.launchFailed(error, reject))
      this.child.once('close', (code) => {
        this.closed(code).then(resolve, reject)
      })
      this.watch()
      if (this.child.pid) this.options.onProcessStart?.(this.child.pid)
      this.options.signal?.addEventListener('abort', this.abort, { once: true })
      // 开始回调可能已经取消；AbortSignal 不会重放过去的事件。
      if (this.options.signal?.aborted) this.abort()
      else this.opened = this.open()
    })
  }

  private readonly abort = (): void => this.terminate({ interrupt: true })

  private watch(): void {
    readBoundedLines({
      stream: this.child.stdout,
      onLine: (line) => this.connection.receive(line),
      onOverflow: () => {
        this.outputOverflow = true
        this.terminate({ interrupt: false })
      },
      maxTotalBytes: maxOutputBytes,
    })
    // 双向执行的失败原因都在协议里；app-server 的 stderr 是运行日志，会混入与本次执行无关的报错，不能用来判断失败原因。
    this.child.stderr.resume()
    this.child.stdin.on('error', () => this.disconnected())
    this.timers.push(
      armTimeout(() => {
        this.timedOut = true
        this.terminate({ interrupt: true })
      }, totalTimeoutMs(this.options)),
    )
  }

  private async open(): Promise<void> {
    try {
      await this.connection.open(this.request)
      if (this.phase !== 'opening' || this.termination) return
      this.phase = 'working'
      this.options.onLiveInput?.(this.connection)
    } catch (error) {
      if (error instanceof WorkNotStartedError) {
        error.sessionId = this.request.sessionId
        this.notStarted = error
      }
      this.terminate({ interrupt: false })
    }
  }

  private write(line: string): void {
    if (this.child.stdin.writable) this.child.stdin.write(`${line}\n`, 'utf8')
    else this.disconnected()
  }

  /** 首条消息是否送达还不确定时断开，按输入失败处理；之后的断开由进程退出得出结论。 */
  private disconnected(): void {
    if (this.inputClosed() || this.termination) return
    this.inputFailed ||= this.phase === 'opening'
    this.lifetime.abort()
    this.connection.close()
    this.terminate({ interrupt: false })
  }

  private emit(event: CliEvent): void {
    this.options.onEvent?.(event)
    this.collector.accept(event)
  }

  private inputClosed(): boolean {
    return this.phase === 'draining' || this.phase === 'finished'
  }

  /** 后台任务何时结束由 CLI 决定，与一次性执行相同：只受总时限约束，仍可停止。 */
  private drain(): void {
    this.phase = 'draining'
    this.options.onLiveInput?.('waiting')
    if (!this.termination) this.child.stdin.end()
  }

  private finished(how: 'exit' | 'stop' = 'exit'): void {
    this.lifetime.abort()
    this.phase = 'finished'
    this.options.onLiveInput?.('waiting')
    // 已在终止时保留输入，避免根进程先行退出，使终止端口找不到进程树。
    if (this.termination) return
    if (how === 'stop') return this.stop({ interrupt: false })
    this.child.stdin.end()
    this.timers.push(
      armTimeout(() => this.stop({ interrupt: false }), this.limits.exitMs),
    )
  }

  /** 工作已完成时进程正在自行退出，取消与超时都等它结束，不与之争抢。 */
  private terminate(how: { interrupt: boolean }): void {
    if (this.phase !== 'finished') this.stop(how)
  }

  private stop(how: { interrupt: boolean }): void {
    // 没有 PID 说明进程没能启动，由 error 事件报告原因。
    if (this.exited || !this.child.pid) return
    this.lifetime.abort()
    this.termination ??= this.stopTree(how.interrupt)
  }

  /** 中断只让会话停在完整的位置；是否已停止仍由终止端口对整棵进程树确认。 */
  private async stopTree(interrupt: boolean): Promise<boolean> {
    this.options.onLiveInput?.('waiting')
    if (interrupt)
      await within(this.connection.interrupt(), this.limits.interruptMs)
    return stopCli(this.child, this.options)
  }

  private launchFailed(error: Error, reject: (error: Error) => void): void {
    this.exited = true
    this.release()
    reject(error)
  }

  private release(): void {
    this.lifetime.abort()
    this.connection.close()
    for (const timer of this.timers) clearTimeout(timer)
    this.gate.dispose()
    this.options.signal?.removeEventListener('abort', this.abort)
  }

  /** 以工作完成为准：中途退出即使退出码为 0 也不是成功，收尾时被终止也不算失败。 */
  private exitCode(code: number | null): number {
    if (this.phase === 'finished') return 0
    return this.phase === 'draining' && code === 0 ? 0 : code || 1
  }

  private async closed(code: number | null): Promise<CliRunResult> {
    this.exited = true
    this.release()
    await this.opened
    const stopped = this.termination ? await this.termination : true
    const aborted = this.options.signal?.aborted ?? false
    // 停止没有确认、已取消或已超时都不能改道，由下方按原因报告。
    const canFallBack = stopped && !aborted && !this.timedOut
    if (this.notStarted && canFallBack) throw this.notStarted
    return this.collector.settle({
      stopped,
      inputFailed: this.inputFailed && !aborted,
      outputOverflow: this.outputOverflow,
      timedOut: this.timedOut,
      aborted,
      code: this.exitCode(code),
      stderr: '',
    })
  }
}
