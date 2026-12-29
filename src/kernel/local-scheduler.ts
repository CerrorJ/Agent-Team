import { runSchema } from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { executeQueuedRun, type CliExecutionPort } from './run-execution.js'
import { RunSettlementError } from './run-outcome.js'
import {
  cancelQueuedRun,
  isStorageFailure,
  recoverRuns,
  requestRunStop,
  settleRun,
} from './run-recovery.js'
import { recoverLiveInput } from './live-input.js'
import { queueBlocker } from './queue-rules.js'
import { advanceTeams } from './team-dispatch.js'
import { stopWaitingTeams } from './team-stop.js'
import { advanceSchedules, recoverSchedules } from './schedule-timer.js'
import { refreshTeamProgress } from './team-progress.js'
import type { CredentialResolver } from './credential-contracts.js'
import type { KernelHealth } from './health-contracts.js'
import { expireHumanRequests } from './human-expiration.js'
import { CompactionRunner } from './context-compaction.js'
import { nativeCliSessions, type CliSessionPort } from './cli-session-port.js'

type ActiveExecution = { controller: AbortController; finished: Promise<void> }

/**
 * 活动句柄在微任务前登记，避免连续命令重复启动；恢复不依赖旧 PID 猜测进程死亡。
 * 能落库的错误归单个 Run；无法落库或调度本身出错才降级，直到重启不再接受新执行，
 * 但降级后仍转发停止请求，活动进程不会失去控制。
 */
export class LocalScheduler {
  private readonly active = new Map<string, ActiveExecution>()
  /** 进程已有结论但结果没能写入数据库的执行，值为待补写的失败码。 */
  private readonly unsettled = new Map<string, string>()
  /** 本次启动前遗留的待确认执行；进程不归本次生命周期持有，不阻断退出。 */
  private inherited = new Set<string>()
  private closing = false
  private faulted = false
  private readonly compactions: CompactionRunner
  private readonly expirationTimer: ReturnType<typeof setInterval>

  constructor(
    private readonly options: {
      store: WorkspaceStore
      dataDirectory: string
      execute?: CliExecutionPort
      credentials?: CredentialResolver
      /** 已准备恢复备份时不再触发定时任务，避免写入即将被替换的数据。 */
      schedulesHeld?: () => boolean
      sessions?: CliSessionPort
    },
  ) {
    this.compactions = new CompactionRunner({
      store: options.store,
      sessions: options.sessions ?? nativeCliSessions,
      ...(options.credentials ? { credentials: options.credentials } : {}),
      onSettled: () => this.kick(),
    })
    this.expirationTimer = setInterval(() => this.kick(), 1000)
    this.expirationTimer.unref()
  }

  health(): KernelHealth {
    return this.faulted
      ? { state: 'degraded', code: 'SCHEDULER_DEGRADED' }
      : { state: 'running' }
  }

  /** 受理前检查；降级时拒绝新的执行意图，不影响停止、对账与只读操作。 */
  assertAccepting(): void {
    if (this.faulted) throw new Error('SCHEDULER_DEGRADED')
  }

  recover(): void {
    recoverLiveInput(this.options.store)
    this.inherited = recoverRuns(this.options.store)
    recoverSchedules(this.options.store)
    this.compactions.recover()
    this.kick()
  }

  /** 不向调用方抛错：触发它的命令已经提交，调度故障通过健康状态呈现。 */
  kick(): void {
    if (this.closing) return
    this.forwardStops()
    if (this.faulted) {
      this.retryUnsettled()
      return
    }
    try {
      expireHumanRequests(this.options.store)
      refreshTeamProgress(this.options.store)
      advanceTeams(this.options.store)
      if (!this.options.schedulesHeld?.()) advanceSchedules(this.options)
      this.compactions.advance()
      this.startQueued()
    } catch {
      this.faulted = true
    }
  }

  /** 先于其他调度步骤，且逐个隔离：一条记录读取失败不能挡住其他进程的停止。 */
  private forwardStops(): void {
    for (const [id, execution] of this.active) {
      try {
        const run = this.options.store.get('runs', id, runSchema)
        if (run.status === 'stopping') execution.controller.abort()
      } catch {
        this.faulted = true
      }
    }
  }

  private startQueued(): void {
    const store = this.options.store
    for (const run of store.list('runs', runSchema)) {
      if (run.status !== 'queued' || this.active.has(run.id)) continue
      if (
        queueBlocker({ store, run, reservedIds: new Set(this.active.keys()) })
      )
        continue
      this.start(run.id)
    }
  }

  private start(runId: string): void {
    const controller = new AbortController()

    const finished = Promise.resolve()
      .then(() =>
        executeQueuedRun(
          {
            store: this.options.store,
            runId,
            dataDirectory: this.options.dataDirectory,
            controller,
            ...(this.options.credentials
              ? { credentials: this.options.credentials }
              : {}),
          },
          this.options.execute,
        ),
      )
      .catch((error: unknown) => this.contain(runId, error))
      .then(() => {
        this.active.delete(runId)
        this.kick()
      })

    this.active.set(runId, { controller, finished })
  }

  /** 非存储错误改记为该 Run 待确认；存储错误或连待确认都写不进时才降级。 */
  private contain(runId: string, error: unknown): void {
    if (!isStorageFailure(error)) {
      try {
        settleRun(this.options.store, runId, 'STATE_UNCERTAIN')
        return
      } catch {
        // 落到下方按全局故障处理。
      }
    }
    this.unsettled.set(
      runId,
      error instanceof RunSettlementError
        ? error.failureCode
        : 'STATE_UNCERTAIN',
    )
    this.faulted = true
  }

  private retryUnsettled(): void {
    for (const [runId, failureCode] of this.unsettled) {
      try {
        settleRun(this.options.store, runId, failureCode)
        this.unsettled.delete(runId)
      } catch {
        // 数据库仍不可写；保留到下次，退出时会据此拒绝确认。
      }
    }
  }

  /** 先停止并等待自己持有的进程，再判断待确认；历史遗留项不能挡住这一步。 */
  async shutdown(): Promise<void> {
    this.closing = true
    clearInterval(this.expirationTimer)
    const { store } = this.options
    for (const [id, execution] of this.active) {
      try {
        requestRunStop(store, id)
      } catch {
        // 停止意图写不进数据库时也必须终止进程。
        this.faulted = true
      }
      execution.controller.abort()
    }
    await Promise.all([
      this.compactions.shutdown(),
      ...[...this.active.values()].map((execution) => execution.finished),
    ])
    this.retryUnsettled()
    for (const run of store.list('runs', runSchema))
      if (run.status === 'queued') cancelQueuedRun(store, run.id)
    stopWaitingTeams(store)
    this.assertKnown()
  }

  /** 降级本身不阻断退出；只有结果未落库或本次新产生的待确认才不能宣称安全停止。 */
  private assertKnown(): void {
    const uncertain = this.options.store
      .list('runs', runSchema)
      .some(
        (run) =>
          run.processState === 'uncertain' && !this.inherited.has(run.id),
      )

    if (this.unsettled.size || uncertain) throw new Error('STATE_UNCERTAIN')
  }
}
