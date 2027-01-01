import { openScheduleQuery } from './schedule-query.js'
import { endObservation } from './execution-observations.js'
import { prepareHandoff } from './cli-handoff.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { executionModel } from './model-runtime.js'
import type { RunCliOptions } from '../cli/runner.js'
import { executeWithLiveInput } from '../cli/interactive-execution.js'
import type { CliRunResult } from '../cli/types.js'
import { projectSchema, runSchema, type Run } from './business-contracts.js'
import {
  applyWorkspaceInputs,
  prepareRunWorkspace,
  validateWorkspaceContinuation,
} from './run-workspace.js'
import { captureRunInputs, runInputPatches } from './run-inputs.js'
import { runSessionId } from './conversation-resume.js'
import { finishRun, RunSettlementError } from './run-outcome.js'
import type { WorkspaceStore } from './workspace-store.js'
import type { CredentialResolver } from './credential-contracts.js'
import { closeLiveInput, openLiveInput } from './live-input.js'
import { clearRunPreview } from './live-cli.js'
import { recordRunUsage } from './run-usage.js'
import { executionFailureCode } from './execution-failure.js'
import { backendLimits } from './backend-limits.js'
import { attachmentAccess, attachmentSource } from './attachment-store.js'
import { buildRunCliOptions } from './run-cli-options.js'
import {
  prepareRunSkills,
  recordSkillCleanupFailure,
  removeEarlierRunSkills,
  tryRemoveSharedRunSkills,
  verifyRunSkills,
} from './run-skills.js'

export type CliExecutionPort = (options: RunCliOptions) => Promise<CliRunResult>

interface ExecutionContext {
  store: WorkspaceStore
  runId: string
  dataDirectory: string
  controller: AbortController
  credentials?: CredentialResolver
}
/** 执行准备意图先提交；Git 与 CLI 在事务外执行，结束证据返回后再落终态。 */
export const executeQueuedRun = async (
  input: ExecutionContext,
  execute: CliExecutionPort = executeWithLiveInput,
): Promise<void> => {
  const { store, runId, controller } = input
  let staged: Run | undefined
  let handoff: ReturnType<typeof prepareHandoff>
  try {
    if (!prepareState(store, runId)) return
    openLiveInput({ store, runId, controller })
    let run = store.get('runs', runId, runSchema)

    handoff = prepareHandoff(store, run, input.dataDirectory)
    const access = runAccess(store, run, input.dataDirectory, handoff)
    const runtime = await executionModel(run, input.credentials, access)

    run = prepareExecutionDirectory(input, run)
    staged = run
    prepareRunSkills({ store, run, dataDirectory: input.dataDirectory })
    assertReadOnlyConfig(run)
    controller.signal.throwIfAborted()
    const segmentId = markRunning(store, run)

    const result = await executeSegment(
      { ...input, run, segmentId, runtime, handoff: handoff?.prompt },
      execute,
    )

    await closeLiveInput(store, runId)
    backendLimits.clear(run.roleSnapshot)
    recordRunUsage(store, runId, result.stats)
    verifyRunSkills(store, run)

    finishRun({ store, runId, result, dataDirectory: input.dataDirectory })
  } catch (error) {
    await closeLiveInput(store, runId)
    const failureCode = executionFailureCode(error, staged?.roleSnapshot)

    settleFailure({ store, runId, failureCode })
  } finally {
    endObservation(store, runId)
    clearRunPreview(store, runId)
    if (staged) cleanRunSkills(store, staged)
    handoff?.extra?.dispose()
  }
}

/** 等待凭据期间可能已受理停止；必须在建立工作树、写入输入之前确认仍是同一次准备。 */
const assertStillPreparing = (input: {
  store: WorkspaceStore
  run: Run
  controller: AbortController
}): Run => {
  input.controller.signal.throwIfAborted()
  const current = input.store.get('runs', input.run.id, runSchema)
  if (current.status !== 'preparing' || current.version !== input.run.version)
    throw new Error('VERSION_CONFLICT: 执行已改变')
  return current
}

/** 连失败都写不进数据库时，把原失败码交给调度器，不能让持久状态无人负责。 */
const settleFailure = (input: {
  store: WorkspaceStore
  runId: string
  failureCode: string
}): void => {
  try {
    finishRun(input)
  } catch (error) {
    throw new RunSettlementError(input.failureCode, error)
  }
}

/** 文件清理失败只记到本 Run，既不覆盖已落库的结果，也不影响其他任务。 */
const cleanRunSkills = (store: WorkspaceStore, run: Run): void => {
  const failure = tryRemoveSharedRunSkills(run)
  if (failure)
    store.transaction(() => recordSkillCleanupFailure(store, run.id, failure))
}

const markRunning = (store: WorkspaceStore, run: Run): string =>
  store.transaction(() => {
    const segmentId = run.continuation ? randomUUID() : run.id
    store.database
      .prepare(
        'INSERT INTO execution_segments(id,run_id,session_id) VALUES(?,?,?)',
      )
      .run(segmentId, run.id, runSessionId(run) ?? null)
    store.updateRun({
      ...run,
      version: run.version + 1,
      status: 'running',
      startedAt: run.startedAt ?? new Date().toISOString(),
      processState: 'active',
      continuation: null,
    })
    return segmentId
  })

const prepareState = (store: WorkspaceStore, runId: string): boolean => {
  const run = store.get('runs', runId, runSchema)
  if (run.status === 'cancelled') return false
  if (run.status !== 'queued') throw new Error('RUN_NOT_QUEUED')
  // 升级前排队的试运行不再有意义，按失败收尾，不启动 CLI。
  if (run.purpose === 'role_trial') throw new Error('TASK_NOT_EXECUTABLE')
  store.transaction(() =>
    store.updateRun({
      ...run,
      status: 'preparing',
      version: run.version + 1,
      inputDeliveryIds: run.continuation
        ? run.inputDeliveryIds
        : captureRunInputs(store, run),
    }),
  )
  return true
}

const prepareInputs = (store: WorkspaceStore, run: Run): Run => {
  const inputTree = applyWorkspaceInputs(run, runInputPatches(store, run))
  const prepared = { ...run, inputTree, version: run.version + 1 }
  store.transaction(() => store.updateRun(prepared))
  return prepared
}

const prepareExecutionDirectory = (
  input: {
    store: WorkspaceStore
    controller: AbortController
    dataDirectory: string
  },
  prepared: Run,
): Run => {
  const { store, controller, dataDirectory } = input
  const run = assertStillPreparing({ store, controller, run: prepared })
  const project = store.get('projects', run.projectId, projectSchema)
  if (run.continuation) {
    validateWorkspaceContinuation({ project, run, dataDirectory })
    return run
  }
  prepareRunWorkspace({ project, run, dataDirectory })
  removeEarlierRunSkills(store, run)
  return prepareInputs(store, run)
}

const assertReadOnlyConfig = (run: Run) => {
  // 项目自带的 Codex 配置可以加载 MCP，会绕过只读角色的沙箱。
  if (
    run.roleSnapshot.cli === 'codex' &&
    run.roleSnapshot.permission === 'read-only' &&
    existsSync(join(run.workDirectory, '.codex/config.toml'))
  )
    throw new Error('CAPABILITY_UNSUPPORTED')
}

const runAccess = (
  store: WorkspaceStore,
  run: Run,
  root: string,
  handoff: ReturnType<typeof prepareHandoff>,
) => {
  const access = attachmentAccess(root, run, attachmentSource(store, run))
  if (handoff?.extra) access.directories.push(handoff.extra.directory)
  return access
}

// 权限由已固定的 Run 决定。通道不可用时保留原有按段查询路径，所有写入仍需确认进程结束。
const executeSegment = async (
  input: Parameters<typeof buildRunCliOptions>[0],
  execute: CliExecutionPort,
) => {
  const { run, store, controller, segmentId, runtime } = input
  const env = runtime.queryEnv
  const signal = controller.signal

  const query = env
    ? await openScheduleQuery({ run, store, segmentId, signal }).catch(
        () => undefined,
      )
    : undefined

  try {
    signal.throwIfAborted()
    if (query && env) {
      env.WEFTPILOT_TOOL_TIMING = query.endpoint
      if (run.appTools?.includes('schedule_manage'))
        env.WEFTPILOT_QUERY = query.endpoint
    }
    return await execute(buildRunCliOptions(input))
  } finally {
    query?.close()
  }
}
