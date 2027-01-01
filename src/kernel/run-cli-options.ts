import { startObservation } from './execution-observations.js'
import { askNative, askQuestions } from './native-requests.js'
import type { RunCliOptions } from '../cli/runner.js'
import type { ProcessStopReport } from '../cli/process-stop.js'
import type { CliEvent } from '../cli/types.js'
import { runSchema, type Run } from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import type { executionModel } from './model-runtime.js'
import { DISPATCH_TOOL } from '../domain/team-dispatch.js'
import { runSessionId } from './conversation-resume.js'
import { conversationPrompt } from './conversation-prompt.js'
import { runSkillContext } from './run-skills.js'
import { runToolContext } from './run-tools.js'
import {
  attachmentContext,
  nativeImages,
  attachmentSource,
} from './attachment-store.js'
import { activityDetail } from './activity-detail.js'
import { recordLiveCli } from './live-cli.js'
import { changeLiveInput } from './live-input.js'

/** 单段执行时限；对账也用它限定可归属后代的创建时间。 */
export const segmentTimeoutMs = 30 * 60_000

/** 每段使用固定Run快照，进程证据只写入当前段，不回写已结束的历史段。 */
export const buildRunCliOptions = (input: {
  store: WorkspaceStore
  run: Run
  controller: AbortController
  segmentId: string
  runtime: Awaited<ReturnType<typeof executionModel>>
  handoff?: string | undefined
  dataDirectory: string
}): RunCliOptions => {
  const { store, run, controller, segmentId, runtime } = input
  const runId = run.id
  const sessionId = runSessionId(run)
  const observation = startObservation(store, run, !!sessionId)
  return {
    ...cliRuntime(runtime),
    ...nativeHandlers(store, run, segmentId),
    images: nativeImages(
      input.dataDirectory,
      run,
      attachmentSource(store, run),
    ),
    cwd: run.workDirectory,
    signal: controller.signal,
    timeoutMs: segmentTimeoutMs,
    prompt: segmentPrompt(input),
    ...(sessionId ? { sessionId } : {}),
    stopToolNames: stopTools(run),
    observe: observation.observe,
    onEvent: (event) => {
      if (controller.signal.aborted) return

      observation.event(event)

      const defaultClaude =
        run.roleSnapshot.cli === 'claude' && runtime.environment !== 'isolated'

      if (!recordLiveCli({ store, runId, segmentId, event, defaultClaude }))
        recordActivity({ store, runId, event, controller })
    },
    onLiveInput: (state) => {
      if (state === 'unsupported') observation.execution.mode = 'once'
      changeLiveInput(store, runId, state)
    },
    onProcessStart: (pid) => {
      observation.spawn()
      recordProcess({ store, segmentId, pid, controller })
    },
    onProcessStop: (report) => recordStop({ store, runId, controller, report }),
  }
}

const nativeHandlers = (store: WorkspaceStore, run: Run, segmentId: string) =>
  run.nativeApproval
    ? {
        approve: askNative(store, run.id, segmentId),
        askQuestions: askQuestions(store, run.id, segmentId),
      }
    : {}

const segmentPrompt = (input: Parameters<typeof buildRunCliOptions>[0]) => {
  const { run, store } = input
  return (
    (input.handoff ?? '') +
    (run.continuation?.prompt ?? conversationPrompt(store, run)) +
    attachmentContext(store, input.dataDirectory, run) +
    runToolContext(run) +
    (input.runtime.queryEnv?.WEFTPILOT_QUERY
      ? '\n查看本项目计划或运行记录优先用宿主的 schedule_query，可继续本轮。变更仍用 schedule_manage。'
      : '') +
    runSkillContext(run, store)
  )
}

const recordProcess = (input: {
  store: WorkspaceStore
  segmentId: string
  pid: number
  controller: AbortController
}): void => {
  try {
    input.store.database
      .prepare(
        "UPDATE execution_segments SET pid=?,started_at=?,status='running' WHERE id=?",
      )
      .run(input.pid, new Date().toISOString(), input.segmentId)
  } catch {
    input.controller.abort()
  }
}

const recordActivity = (input: {
  store: WorkspaceStore
  runId: string
  event: CliEvent
  controller: AbortController
}): void => {
  try {
    const run = input.store.get('runs', input.runId, runSchema)

    const total = Number(
      input.store.database
        .prepare(
          "SELECT COUNT(*) AS total FROM workspace_events WHERE aggregate_id=? AND type='run.activity'",
        )
        .get(run.id)?.total,
    )

    if (total > 500) return
    if (input.event.type === 'session')
      input.store.database
        .prepare(
          'UPDATE execution_segments SET session_id=? WHERE run_id=? AND ended_at IS NULL',
        )
        .run(input.event.sessionId, run.id)

    // 保存归一化类型、工具名称与一行摘要（命令、文件或查询），让所有者事后能核对做过什么。
    // 不保存完整工具参数、命令输出、原始 stderr 或文件内容。
    const label =
      total === 500
        ? '日志已达到保留上限'
        : input.event.type === 'tool_start'
          ? input.event.toolName
          : input.event.type === 'fallback'
            ? `fallback:${input.event.reason}`
            : input.event.type

    const detail = total === 500 ? undefined : activityDetail(input.event)

    input.store.transaction(() =>
      input.store.event('run.activity', {
        id: run.id,
        version: run.version,
        label,
        ...(detail ? { detail } : {}),
      }),
    )
  } catch {
    input.controller.abort()
  }
}

const recordStop = (input: {
  store: WorkspaceStore
  runId: string
  controller: AbortController
  report: ProcessStopReport
}): void => {
  const { store, runId, report, controller } = input
  try {
    const run = store.get('runs', runId, runSchema)
    store.transaction(() =>
      store.event('run.activity', {
        id: runId,
        version: run.version,
        label: `process_stop:${report.outcome}:${report.exitCode ?? report.errorCode ?? 'none'}:${report.durationMs}ms`,
      }),
    )
  } catch {
    controller.abort()
  }
}

const stopTools = (run: Run) => [
  'request_clarification',
  'request_approval',
  'request_plan_review',
  'mcp__agent_team__request_clarification',
  'mcp__agent_team__request_approval',
  'mcp__agent_team__request_plan_review',
  ...(run.teamRound === undefined
    ? []
    : [DISPATCH_TOOL, `mcp__agent_team__${DISPATCH_TOOL}`]),
  ...(run.appTools ?? []).flatMap((tool) => [tool, `mcp__agent_team__${tool}`]),
]

const cliRuntime = ({
  adapter,
  env,
  environment,
}: Awaited<ReturnType<typeof executionModel>>) => ({
  adapter,
  env,
  ...(environment ? { environment } : {}),
})
