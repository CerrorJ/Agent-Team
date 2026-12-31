import type { CompactCliSessionResult } from '../cli/native-compact.js'
import {
  runSchema,
  taskSchema,
  type BusinessCommand,
  type Run,
  type Task,
} from './business-contracts.js'
import type { CliSessionPort } from './cli-session-port.js'
import type { TaskCompaction } from './conversation-session-contracts.js'
import { createResume, resumableRun } from './conversation-resume.js'
import type { CredentialResolver } from './credential-contracts.js'
import {
  assertDirectlyExecutable,
  assertNotCompacting,
} from './execution-eligibility.js'
import { executionModel } from './model-runtime.js'
import { assertTaskNotArchived } from './task-archive.js'
import { captureTaskEngine } from './task-engine.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 整理会真实调用模型，但不使用工具；过久没有结论按失败处理，不影响原会话。 */
const compactionTimeoutMs = 15 * 60_000

/** 与 Agent-Team 的 /compact 一致：只整理空闲对话当前的 CLI 会话，会话标识不变。 */
export const requestCompaction = (
  store: WorkspaceStore,
  command: Extract<BusinessCommand, { type: 'task.compact' }>,
): { id: string } => {
  const task = store.get('tasks', command.taskId, taskSchema)
  assertTaskNotArchived(task)
  assertDirectlyExecutable(task)
  if (task.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT')
  if (task.status === 'in_progress') throw new Error('RUN_ACTIVE')
  assertNotCompacting(task)
  const { sourceRunId } = currentSession(store, task)
  store.updateTask({
    ...task,
    version: task.version + 1,
    compaction: {
      status: 'running',
      runId: sourceRunId,
      ...(command.instructions ? { instructions: command.instructions } : {}),
      startedAt: new Date().toISOString(),
      endedAt: null,
      code: null,
    },
  })
  return { id: task.id }
}

const currentSession = (store: WorkspaceStore, task: Task) => {
  const source = resumableRun(store, task)
  if (!source) throw new Error('COMPACTION_SESSION_MISSING')
  const { roleSnapshot } = captureTaskEngine(store, task)
  if (roleSnapshot.cli === 'agy') throw new Error('CAPABILITY_UNSUPPORTED')
  const resume = createResume({ store, source, task, role: roleSnapshot })
  if (!resume.sessionId) throw new Error('COMPACTION_SESSION_MISSING')
  return { sourceRunId: resume.sourceRunId, sessionId: resume.sessionId }
}

type ActiveCompaction = { controller: AbortController; finished: Promise<void> }

/** 持有进行中的整理；待整理意图先落库，进程在事务外运行，结论再写回对话。 */
export class CompactionRunner {
  private readonly active = new Map<string, ActiveCompaction>()

  constructor(
    private readonly options: {
      store: WorkspaceStore
      sessions: CliSessionPort
      credentials?: CredentialResolver
      /** 整理结束后唤醒调度器。 */
      onSettled: () => void
    },
  ) {}

  /** 上次退出时未完成的整理：会话由 CLI 自己保存，没有完成就等于没有整理。 */
  recover(): void {
    for (const task of this.running())
      this.settle(task.id, { status: 'failed', code: 'COMPACTION_INTERRUPTED' })
  }

  advance(): void {
    for (const task of this.running())
      if (!this.active.has(task.id)) this.start(task)
  }

  async shutdown(): Promise<void> {
    for (const { controller } of this.active.values()) controller.abort()
    await Promise.all([...this.active.values()].map((item) => item.finished))
  }

  private running(): Task[] {
    return this.options.store
      .list('tasks', taskSchema)
      .filter((task) => task.compaction?.status === 'running')
  }

  private start(task: Task): void {
    const controller = new AbortController()

    const finished = this.compact(task, controller.signal)
      .then(
        ({ compacted }) =>
          compacted
            ? { status: 'succeeded' as const, code: null }
            : { status: 'skipped' as const, code: null },
        () => ({
          status: 'failed' as const,
          code: controller.signal.aborted
            ? 'COMPACTION_INTERRUPTED'
            : 'COMPACTION_FAILED',
        }),
      )
      .then((result) => this.settle(task.id, result))
      .finally(() => {
        this.active.delete(task.id)
        this.options.onSettled()
      })

    // 结论写不进数据库时保持“进行中”，由下次启动按中断处理。
    this.active.set(task.id, {
      controller,
      finished: finished.catch(() => undefined),
    })
  }

  private async compact(
    task: Task,
    signal: AbortSignal,
  ): Promise<CompactCliSessionResult> {
    const { store, sessions, credentials } = this.options
    const { sourceRunId, sessionId } = currentSession(store, task)
    const source = store.get('runs', sourceRunId, runSchema)
    // 模型与服务取对话当前的选择，权限与工具仍按原执行的快照限制。
    const run: Run = { ...source, ...captureTaskEngine(store, task) }
    const runtime = await executionModel(run, credentials)
    signal.throwIfAborted()
    return sessions.compact({
      ...runtime,
      sessionId,
      cwd: source.workDirectory,
      signal,
      timeoutMs: compactionTimeoutMs,
      ...(task.compaction?.instructions
        ? { instructions: task.compaction.instructions }
        : {}),
    })
  }

  private settle(
    taskId: string,
    result: Pick<TaskCompaction, 'status' | 'code'>,
  ): void {
    const { store } = this.options
    store.transaction(() => {
      const task = store.get('tasks', taskId, taskSchema)
      if (task.compaction?.status !== 'running') return
      store.updateTask({
        ...task,
        version: task.version + 1,
        compaction: {
          ...task.compaction,
          ...result,
          endedAt: new Date().toISOString(),
        },
      })
    })
  }
}
