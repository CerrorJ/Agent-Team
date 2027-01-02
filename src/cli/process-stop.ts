import { spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'

export interface ProcessStopReport {
  method: 'windows-taskkill'
  outcome: 'confirmed' | 'failed' | 'timeout'
  exitCode: number | null
  errorCode: string | null
  durationMs: number
}

/**
 * 从 taskkill 输出取出整棵树的 PID；只看数字，不受系统语言影响。
 * 每个目标都连同父进程列出，根进程的父进程就是本进程，因此同时出现二者才证明
 * 枚举时根进程仍在。根进程已先退出时输出只有它自己，遗留的后代不会列出，不能据此确认。
 */
export const listedProcesses = (
  output: string,
  root: number,
  parent: number = process.pid,
): number[] | undefined => {
  const listed = new Set((output.match(/\d+/g) ?? []).map(Number))
  if (!listed.has(root) || !listed.delete(parent)) return undefined
  return [...listed]
}

const processExists = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * 子进程恰好在终止期间自行退出时，taskkill 会整体返回失败。只有它列出的每个进程
 * 都确认不存在，才能认定整棵树已结束；仍有一个存在或清单不全就保持失败。
 */
const confirmListedExit = async (
  output: string,
  root: number,
): Promise<boolean> => {
  const listed = listedProcesses(output, root)
  if (!listed) return false
  for (let attempt = 0; attempt < 20; attempt++) {
    if (!listed.some(processExists)) return true
    await delay(100)
  }
  return false
}

/**
 * 向进程组发送信号，只有 ESRCH 才证明进程组已不存在。macOS 上进程组只剩已退出、
 * 尚未回收的进程时返回 EPERM，与无权终止的存活进程无法区分，由调用方继续等待。
 */
const groupGone = (pid: number, signal: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(-pid, signal)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

const waitForGroupExit = async (
  pid: number,
  attempts: number,
): Promise<boolean> => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (groupGone(pid, 0)) return true
    await delay(100)
  }
  return false
}

/** 只终止本次创建的子进程树/进程组，不对恢复时来源不明的 PID 执行终止。 */
export const terminateCli = async (
  child: ChildProcess,
  report?: (result: ProcessStopReport) => void,
): Promise<boolean> => {
  if (!child.pid) return false
  if (process.platform === 'win32')
    return terminateWindowsTree(child.pid, report)
  const pid = child.pid
  if (groupGone(pid, 'SIGTERM') || (await waitForGroupExit(pid, 30)))
    return true
  return groupGone(pid, 'SIGKILL') || waitForGroupExit(pid, 20)
}

const terminateWindowsTree = async (
  pid: number,
  report?: (result: ProcessStopReport) => void,
): Promise<boolean> => {
  const startedAt = Date.now()
  const { output, ...result } = await runTaskkill(pid)

  const confirmed =
    result.exitCode === 0 ||
    (result.exitCode !== null && (await confirmListedExit(output, pid)))

  const failure = result.timedOut ? 'timeout' : 'failed'
  notifyStop(report, {
    method: 'windows-taskkill',
    outcome: confirmed ? 'confirmed' : failure,
    exitCode: result.exitCode,
    errorCode: result.errorCode,
    durationMs: Date.now() - startedAt,
  })
  return confirmed
}

interface TaskkillResult {
  exitCode: number | null
  errorCode: string | null
  timedOut: boolean
  output: string
}

const runTaskkill = (pid: number): Promise<TaskkillResult> =>
  new Promise((resolve) => {
    // 不从任务工作目录或 CLI 的 PATH 查找系统终止工具。
    const executable = join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'taskkill.exe',
    )

    const killer = spawn(executable, ['/pid', String(pid), '/t', '/f'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    })

    let output = ''

    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString('latin1')).slice(-65_536)
    }

    const finish = (result: Partial<TaskkillResult>) => {
      clearTimeout(timer)
      resolve({
        exitCode: null,
        errorCode: null,
        timedOut: false,
        output,
        ...result,
      })
    }

    const timer = setTimeout(() => {
      killer.kill()
      finish({ timedOut: true })
    }, 7_000)

    killer.stdout.on('data', collect)
    killer.stderr.on('data', collect)
    killer.once('error', (error: NodeJS.ErrnoException) =>
      finish({ errorCode: error.code ?? 'UNKNOWN' }),
    )
    killer.once('close', (exitCode) => finish({ exitCode }))
  })

const notifyStop = (
  report: ((result: ProcessStopReport) => void) | undefined,
  result: ProcessStopReport,
): void => {
  try {
    report?.(result)
  } catch {
    // 诊断观察者不参与终止判定，不能使已完成的终止 Promise 永久悬挂。
  }
}
