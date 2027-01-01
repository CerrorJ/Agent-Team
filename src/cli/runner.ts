import { spawnCli } from './spawn-cli.js'
import { cliEnvironment } from './execution-environment.js'
import type { ChildProcess } from 'node:child_process'
import { terminateCli, type ProcessStopReport } from './process-stop.js'
import { armTimeout } from './timeout.js'
import { promptInputForPlatform } from './types.js'
import { readBoundedLines } from './bounded-lines.js'
import { writeCliInput } from './input-stream.js'
import { cliModelOptions } from './model-options.js'
import type { LiveInputState } from './interactive.js'
import { createStopToolGate } from './stop-tool-gate.js'
import { runWithProviderRetry, totalTimeoutMs } from './provider-attempts.js'
import { RunCollector } from './run-collector.js'
import type { CliAdapter, CliEvent, CliRunResult } from './types.js'

export { ProviderCliError } from './provider-attempts.js'

export interface RunCliOptions {
  observe?: (event: import('./interactive.js').Observation) => void
  askQuestions?: import('./native-questions.js').AskQuestions
  approve?: import('./interactive.js').NativePrompt
  images?: readonly import('./interactive.js').InputImage[]
  environment?: 'inherit' | 'isolated'
  onProcessStop?: (result: ProcessStopReport) => void
  /** 宿主可替换进程终止端口以验证系统失败；桌面生产路径始终使用默认实现。 */
  stopProcess?: (child: ChildProcess) => Promise<boolean>
  onProcessStart?: (pid: number) => void
  adapter: CliAdapter
  prompt: string
  cwd: string
  sessionId?: string
  signal?: AbortSignal
  timeoutMs?: number
  stopToolNames?: string[]
  /** 停止工具开始后等待完成回执的上限；仅对声明 completed 的适配器生效。 */
  stopToolConfirmMs?: number
  env?: Record<string, string>
  // 调用方按需订阅
  onEvent?: (event: CliEvent) => void
  /** 双向执行可以接收中途消息时给出入口；一次性执行报告 unsupported。 */
  onLiveInput?: (state: LiveInputState) => void
}

// 所有执行入口共用分类/冷却；只有未执行工具或产生结果的轮次可以自动重试。
export const runCli = (options: RunCliOptions): Promise<CliRunResult> =>
  runWithProviderRetry(options, runCliOnce)

// Runner 只读取适配器翻译后的 CliEvent，不再关心供应商的原生字段。
const runCliOnce = (options: RunCliOptions): Promise<CliRunResult> => {
  const {
    adapter,
    prompt,
    cwd,
    sessionId,
    signal,
    stopToolNames = [],
    env,
    onEvent,
  } = options

  // Windows 下 prompt 走 stdin（规避 cmd 转义/乱码），其他平台直接作为命令行参数。
  const promptInput = promptInputForPlatform(process.platform)
  const useStdin = promptInput === 'stdin'

  const cliOptions = cliModelOptions(adapter.id, env)

  const args = sessionId
    ? adapter.buildResumeArgs(prompt, sessionId, promptInput, cliOptions)
    : adapter.buildArgs(prompt, promptInput, cliOptions)

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(`${adapter.displayName} 执行已取消`))
      return
    }

    // 固定用 `['pipe','pipe','pipe']`，让 stdin 始终可写（spawnCli 返回类型按字面量收窄）。
    const child = spawnCli(adapter.command, args, {
      cwd,
      signal,
      env:
        env || options.environment === 'isolated'
          ? { ...cliEnvironment(options.environment), ...env }
          : undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    if (child.pid) options.onProcessStart?.(child.pid)
    let termination: Promise<boolean> | undefined

    // taskkill 返回 128 表示有目标在终止时已不存在；部分子进程终止失败时也可能是 128，
    // 所以它单独不能证明根进程已结束，必须与根进程自身的退出码一起判断。
    let targetMissing = false

    const terminate = () => {
      termination ??= stopCli(child, {
        ...options,
        onProcessStop: (report) => {
          targetMissing = report.exitCode === 128
          options.onProcessStop?.(report)
        },
      })
    }

    const awaitsCompletion = adapter.stopToolConfirmation === 'completed'

    const stopGate = createStopToolGate({
      toolNames: stopToolNames,
      confirmation: awaitsCompletion ? 'completed' : 'start',
      confirmMs: options.stopToolConfirmMs,
      terminate,
    })

    let inputFailed = false
    writeCliInput({
      stream: child.stdin,
      prompt: useStdin && !signal?.aborted ? prompt : undefined,
      failed: () => {
        // 用户取消仍以终止端口确认为准；工具先请求停止不能掩盖未送达的正文。
        if (signal?.aborted) return
        inputFailed = true
        terminate()
      },
    })
    // spawn 的 signal 选项只杀直接子进程（cmd 外壳），Windows 下 claude.exe/codex.exe 会变孤儿；
    // 额外监听 abort 用 killCli 连进程树一起清。
    const abort = terminate
    signal?.addEventListener('abort', abort, { once: true })
    // 开始回调（例如持久化PID失败）可能已经取消；AbortSignal不会重放过去的事件。
    if (signal?.aborted) terminate()
    let outputOverflow = false

    const collector = new RunCollector({
      adapter,
      gate: stopGate,
      env,
      sessionId,
    })

    let stderr = ''
    let settled = false
    let timedOut = false

    const timer = armTimeout(() => {
      timedOut = true
      terminate()
    }, totalTimeoutMs(options))

    const finish = () => {
      clearTimeout(timer)
      stopGate.dispose()
      signal?.removeEventListener('abort', abort)
    }

    const fail = (error: Error) => {
      if (settled) return
      settled = true
      finish()
      reject(error)
    }

    const onLine = (line: string) => {
      for (const event of adapter.parseEvents(line)) {
        onEvent?.(event)
        collector.accept(event)
      }
    }

    readBoundedLines({
      stream: child.stdout,
      onLine,
      onOverflow: () => {
        outputOverflow = true
        terminate()
      },
    })

    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr = (stderr + chunk.toString()).slice(-65_536)
    })
    child.once('error', (error) => {
      if (timedOut) {
        fail(new Error(`${adapter.displayName} 执行超时`))
        return
      }
      if (signal?.aborted) {
        fail(new Error(`${adapter.displayName} 执行已取消`))
        return
      }
      fail(error)
    })
    child.once('close', async (code) => {
      if (settled) return
      const stopped = termination ? await termination : true

      // 完成事件与进程自行正常退出可能同时到达：被 taskkill 强制结束的根进程退出码是 1，
      // 退出码 0 说明它自行收尾，结束证据与普通成功执行相同。其他终止失败仍不能证明进程
      // 已结束，保持 STATE_UNCERTAIN。
      const exitedBeforeStop =
        awaitsCompletion &&
        !!stopGate.confirmed() &&
        code === 0 &&
        targetMissing

      settled = true
      finish()
      try {
        resolve(
          collector.settle({
            stopped: stopped || exitedBeforeStop,
            inputFailed,
            outputOverflow,
            timedOut,
            aborted: signal?.aborted ?? false,
            code,
            stderr,
          }),
        )
      } catch (error) {
        reject(error as Error)
      }
    })
  })
}

/** 外部终止端口抛错也只表示无法确认，不能使收尾事件逃逸或假报整棵树已结束。 */
export const stopCli = async (
  child: ChildProcess,
  options: RunCliOptions,
): Promise<boolean> => {
  try {
    return options.stopProcess
      ? await options.stopProcess(child)
      : await terminateCli(child, options.onProcessStop)
  } catch {
    return false
  }
}
