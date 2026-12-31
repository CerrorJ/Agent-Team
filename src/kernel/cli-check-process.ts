import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { spawnCli } from '../cli/spawn-cli.js'
import { terminateCli } from '../cli/process-stop.js'
import type { CliCheckInput } from './cli-check-contracts.js'
import type { CliProbeOutcome } from './cli-check-result.js'
import {
  requestCodexModels,
  requestCodexUsage,
  startCodexUsageProbe,
} from './codex-usage-probe.js'

import {
  requestClaudeModels,
  startClaudeModelsProbe,
} from './cli-model-probe.js'

type ProbeChild = ChildProcessByStdio<Writable | null, Readable, Readable>
export interface CliProbeSession {
  result: Promise<CliProbeOutcome>
  stop: () => Promise<boolean>
}
export interface CliProbeOptions {
  cwd: string
  onEnded: () => void
  timeoutMs?: number
  spawn?: (input: CliCheckInput, cwd: string) => ProbeChild
  terminate?: (child: ProbeChild) => Promise<boolean>
}

const startChild = (input: CliCheckInput, cwd: string): ProbeChild => {
  if (
    input.check === 'usage' ||
    (input.check === 'models' && input.cli === 'codex')
  )
    return startCodexUsageProbe(cwd)
  if (input.check === 'models') return startClaudeModelsProbe(cwd)

  const args =
    input.check === 'version'
      ? ['--version']
      : input.cli === 'codex'
        ? ['login', 'status']
        : ['auth', 'status', '--json']

  return spawnCli(input.cli, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** 所有探针进程归内核持有。超时返回未知时继续持有，不能以请求已返回代替进程结束。 */
export const startCliProbe = (
  input: CliCheckInput,
  options: CliProbeOptions,
): CliProbeSession => {
  try {
    if (input.cli === 'agy' && input.check !== 'version')
      throw new Error('CAPABILITY_UNSUPPORTED')
    const child = (options.spawn ?? startChild)(input, options.cwd)
    const catalog = input.check === 'models'

    const tracker = new ProbeTracker(child, options, input.check)

    if (input.check === 'usage' && child.stdin)
      requestCodexUsage({ stdin: child.stdin, stdout: child.stdout })
    if (catalog && child.stdin) {
      if (input.cli === 'codex')
        requestCodexModels({ stdin: child.stdin, stdout: child.stdout })
      else requestClaudeModels(child.stdin)
    }
    return tracker
  } catch {
    options.onEnded()
    return {
      result: Promise.resolve({
        exitCode: null,
        output: '',
        failure: 'unavailable',
        confirmedEnded: true,
      }),
      stop: () => Promise.resolve(true),
    }
  }
}

class ProbeTracker implements CliProbeSession {
  private chunks: Buffer[] = []
  private bytes = 0
  private ended = false
  private resolved = false
  private interrupted = false
  private failure: CliProbeOutcome['failure']
  private stopping: Promise<boolean> | undefined
  private complete: (result: CliProbeOutcome) => void = () => undefined
  private readonly timer: ReturnType<typeof setTimeout>
  readonly result: Promise<CliProbeOutcome>

  constructor(
    private readonly child: ProbeChild,
    private readonly options: CliProbeOptions,
    private readonly check: CliCheckInput['check'],
  ) {
    this.result = new Promise((resolve) => {
      this.complete = resolve
    })
    this.timer = setTimeout(() => {
      void this.interrupt('timeout')
    }, options.timeoutMs ?? 10_000)
    child.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
    if (check !== 'usage' && check !== 'models')
      child.stderr.on('data', (chunk: Buffer) => this.receive(chunk))
    else child.stderr.resume()
    child.once('error', () => this.errored())
    child.once('close', (code) => {
      // 请求终止后的root close不能掩盖整树终止失败；保留未知并阻止退出成功。
      if (!this.interrupted) this.finish(code, true)
    })
  }

  readonly stop = (): Promise<boolean> => {
    if (this.ended) return Promise.resolve(true)
    this.stopping ??= this.completeStop().finally(() => {
      this.stopping = undefined
    })
    return this.stopping
  }

  private async completeStop(): Promise<boolean> {
    if (
      !this.interrupted &&
      this.check === 'models' &&
      (await this.drainModelProbe())
    )
      return true
    // 已退出的根 PID 不能再用于终止进程，尤其不能在下一次退出请求中误伤已重用的 PID。
    if (this.child.exitCode != null || this.child.signalCode != null) {
      const confirmed = await this.waitForExit()

      this.finish(null, confirmed)
      return confirmed
    }
    this.interrupted = true
    this.failure ??= 'failed'

    const confirmed = await (this.options.terminate ?? terminateCli)(
      this.child,
    ).catch(() => false)

    this.finish(null, confirmed)
    return confirmed
  }

  private drainModelProbe(): Promise<boolean> {
    // 退出时不再等待模型目录回复。先关闭输入，让 CLI 自行收尾，再考虑终止整棵进程树。
    if (this.child.stdin?.writable) this.child.stdin.end()
    return this.waitForExit()
  }

  private async waitForExit(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.result.then((outcome) => outcome.confirmedEnded),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 2000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  private finish(exitCode: number | null, confirmedEnded: boolean): void {
    if (confirmedEnded && !this.ended) {
      this.ended = true
      this.options.onEnded()
    }
    if (this.resolved) return
    this.resolved = true
    clearTimeout(this.timer)
    this.complete({
      exitCode,
      output: Buffer.concat(this.chunks).toString('utf8'),
      confirmedEnded,
      ...(this.failure ? { failure: this.failure } : {}),
    })
    this.chunks = []
  }

  private async interrupt(
    reason: NonNullable<CliProbeOutcome['failure']>,
  ): Promise<void> {
    this.failure ??= reason
    await this.stop()
  }

  private receive(chunk: Buffer): void {
    if (this.resolved || this.interrupted) return
    this.bytes += chunk.byteLength
    const outputLimit = this.check === 'models' ? 262144 : 32768
    if (this.bytes > outputLimit) {
      void this.interrupt('output-limit')
      return
    }
    this.chunks.push(chunk)
  }

  private errored(): void {
    this.failure ??= 'unavailable'
    // spawn失败没有pid；运行期错误不能据此断言进程树已经结束。
    if (!this.child.pid) this.finish(null, true)
    else void this.interrupt('failed')
  }
}
