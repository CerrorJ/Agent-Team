import { execFileSync } from 'node:child_process'
import { uptime } from 'node:os'
import { join } from 'node:path'
import type { Run } from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { segmentTimeoutMs } from './run-cli-options.js'

/**
 * - not_started：本段从未提交“运行中”，CLI 没有机会启动；
 * - alive：登记的根进程或可归属的后代仍在运行，任何人都不能确认结束；
 * - ended：根进程与可归属的后代都已不在；
 * - unknown：缺少 PID/时间、系统查询失败或时间互相矛盾，只能由所有者确认。
 */
export type ProcessEvidence = 'not_started' | 'alive' | 'ended' | 'unknown'

/** owner 在 Windows 是父进程 PID，在 POSIX 是进程组号；二者在根进程退出后仍保留。 */
export interface ObservedProcess {
  pid: number
  owner: number
  createdAt: number
}

/** 返回 PID 本身及归它所有的进程；查询失败必须抛错，不能用空列表冒充“已结束”。 */
export type ProcessProbe = (pid: number) => ObservedProcess[]

// 登记时间在 spawn 返回后立即写入，创建时间略早于它；放宽只为容纳慢启动。
const spawnToleranceMs = 60_000

// ps 只精确到秒；超过此余量才创建的同号进程必然是 PID 复用。
const reuseMarginMs = 2_000

const probeTimeoutMs = 20_000

const openSegment = (store: WorkspaceStore, runId: string) =>
  store.database
    .prepare(
      'SELECT pid,started_at FROM execution_segments WHERE run_id=? AND ended_at IS NULL ORDER BY rowid DESC LIMIT 1',
    )
    .get(runId)

/** 缺失的字段变为 0/NaN，由调用方统一按归属不明处理。 */
const launchRecord = (store: WorkspaceStore, runId: string) => {
  const segment = openSegment(store, runId)
  return {
    pid: Number(segment?.pid ?? 0),
    startedAt: Date.parse(String(segment?.started_at ?? '')),
  }
}

/**
 * markRunning 在同一事务里写入执行段与“运行中”，提交之后才调用 CLI。
 * 因此停在准备/停止且没有未结束的段，即可证明本段 CLI 从未启动；
 * 续接执行的旧段在发布人工请求时已经结束，不会混入判断。
 */
export const neverLaunched = (store: WorkspaceStore, run: Run): boolean =>
  ['preparing', 'stopping'].includes(run.status) && !openSegment(store, run.id)

export const inspectRunProcess = (input: {
  store: WorkspaceStore
  run: Run
  probe?: ProcessProbe | undefined
}): ProcessEvidence => {
  const { store, run, probe = probeProcess } = input
  if (neverLaunched(store, run)) return 'not_started'
  const { pid, startedAt } = launchRecord(store, run.id)
  // 段已提交但没有 PID：可能崩溃在启动与登记之间，不能当作未启动。
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(startedAt))
    return 'unknown'
  try {
    return classifyProcess({
      pid,
      startedAt,
      observed: probe(pid),
      bootedAt: Date.now() - uptime() * 1000,
    })
  } catch {
    return 'unknown'
  }
}

/**
 * 判定口径：PID 必须与创建时间同时吻合才算原进程，单独存在的 PID 可能已被复用。
 * CLI 会派生工具子进程，根进程退出不等于执行结束，所以还检查直接归属它的后代：
 * 单段时限内创建的视为本次执行；更晚的可能来自复用同一 PID 的其他程序，归属不明。
 * 主动脱离父子关系/进程组的后代，以及中间进程已退出的更深后代无法追溯，
 * 因此 ended 也只是允许所有者确认的依据，从不单独触发重放。
 */
export const classifyProcess = (input: {
  pid: number
  startedAt: number
  observed: ObservedProcess[]
  bootedAt: number
}): ProcessEvidence => {
  const { pid, startedAt, observed } = input
  const root = observed.find((item) => item.pid === pid)
  if (root && root.createdAt < startedAt - spawnToleranceMs) return 'unknown'
  if (root && root.createdAt <= startedAt + reuseMarginMs) return 'alive'
  // 系统已重启，旧进程不可能存活；此后同号的父进程/进程组都与本次执行无关。
  if (startedAt + reuseMarginMs < input.bootedAt) return 'ended'

  const reusedAt = root?.createdAt ?? Number.POSITIVE_INFINITY

  const descendants = observed.filter(
    (item) =>
      item.pid !== pid &&
      item.createdAt >= startedAt - reuseMarginMs &&
      item.createdAt < reusedAt,
  )

  if (!descendants.length) return 'ended'
  return descendants.some(
    (item) => item.createdAt <= startedAt + segmentTimeoutMs,
  )
    ? 'alive'
    : 'unknown'
}

const probeProcess: ProcessProbe = (pid) =>
  process.platform === 'win32' ? probeWindows(pid) : probePosix(pid)

const probeWindows: ProcessProbe = (pid) => {
  // 固定系统路径，不从任务目录或 PATH 查找；末尾标记用于区分“没有进程”与查询中断。
  const executable = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  )

  const script = [
    "$ErrorActionPreference='Stop'",
    `Get-CimInstance Win32_Process -Filter 'ProcessId=${pid} OR ParentProcessId=${pid}' | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }`,
    "'done'",
  ].join(';')

  // PowerShell 7 的模块路径会让系统自带版本加载到不兼容模块。
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key.toUpperCase() !== 'PSMODULEPATH',
    ),
  )

  const lines = query(
    executable,
    ['-NoProfile', '-NonInteractive', '-Command', script],
    env,
  )

  if (lines.pop() !== 'done') throw new Error('PROCESS_PROBE_FAILED')
  return lines.map((line) => {
    const [id, owner, createdAt] = line.split(' ')
    return observedProcess(id, owner, Number(createdAt))
  })
}

/** spawnCli 在 POSIX 以独立进程组启动 CLI，组号即登记的 PID；僵尸进程不算仍在运行。 */
const probePosix: ProcessProbe = (pid) =>
  query('/bin/ps', ['-A', '-o', 'pid=,pgid=,stat=,lstart='], {
    ...process.env,
    LC_ALL: 'C',
  })
    .map((line) => line.split(/\s+/))
    .filter(
      ([id, group, state]) =>
        (Number(id) === pid || Number(group) === pid) &&
        !state?.startsWith('Z'),
    )
    .map(([id, group, , ...started]) =>
      observedProcess(id, group, Date.parse(started.join(' '))),
    )

const query = (
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): string[] =>
  execFileSync(executable, args, {
    encoding: 'utf8',
    env,
    timeout: probeTimeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

const observedProcess = (
  pid: string | undefined,
  owner: string | undefined,
  createdAt: number,
): ObservedProcess => {
  const value = { pid: Number(pid), owner: Number(owner), createdAt }
  if (!Object.values(value).every(Number.isFinite))
    throw new Error('PROCESS_PROBE_FAILED')
  return value
}
