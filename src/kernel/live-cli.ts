import { liveObservation } from './execution-observations.js'
import type { CliEvent } from '../cli/types.js'
import { runSchema } from './business-contracts.js'
import {
  cliUsageSchema,
  type CliUsage,
  type RunPreview,
} from './live-cli-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { emptySteps, updateSteps, type LiveSteps } from './live-cli-steps.js'

interface Preview {
  text: string
  truncated: boolean
  skipBlock: boolean
  boundary: boolean
}

interface LiveCli {
  drafts: Map<string, Preview>
  steps: Map<string, LiveSteps>
  context: Map<string, number>
  claudeUsage?: { segmentId: string; usage: CliUsage }
}

const ephemeral = new WeakMap<WorkspaceStore, LiveCli>()
const textLimit = 24_000

const liveCli = (store: WorkspaceStore): LiveCli => {
  const current = ephemeral.get(store)
  if (current) return current

  const state = {
    drafts: new Map<string, Preview>(),
    steps: new Map<string, LiveSteps>(),
    context: new Map<string, number>(),
  }

  ephemeral.set(store, state)
  return state
}

export const readRunPreview = (
  store: WorkspaceStore,
  id: string,
): RunPreview | null => {
  const run = store.get('runs', id, runSchema)
  if (run.status !== 'running' || run.processState !== 'active') return null
  return livePreview(liveCli(store), id, liveObservation(store, id))
}

/** 还没有回复文字时，只要已有工具步骤也返回，让对话里能看到 CLI 正在做什么。 */
const hasExecution = (extra: ReturnType<typeof liveObservation>) =>
  Boolean(extra?.execution)

const livePreview = (
  live: LiveCli,
  id: string,
  extra: ReturnType<typeof liveObservation>,
): RunPreview | null => {
  const preview = live.drafts.get(id) ?? { text: '', truncated: false }
  const steps = live.steps.get(id) ?? emptySteps()
  const contextUsedTokens = live.context.get(id)
  if (!preview.text.trim() && !steps.steps.length && !hasExecution(extra))
    return null
  return {
    ...extra,
    text: preview.text,
    truncated: preview.truncated,
    steps: steps.steps,
    omittedSteps: steps.omitted,
    ...(contextUsedTokens === undefined ? {} : { contextUsedTokens }),
  }
}

export const clearRunPreview = (store: WorkspaceStore, id: string) => {
  liveCli(store).drafts.delete(id)
  liveCli(store).steps.delete(id)
  liveCli(store).context.delete(id)
}

/** 最近一次模型调用占用的上下文；只有 Claude 逐次回报。 */
export const readRunContext = (
  store: WorkspaceStore,
  id: string,
): number | undefined => liveCli(store).context.get(id)

export const readClaudeUsage = (store: WorkspaceStore): CliUsage | null =>
  liveCli(store).claudeUsage?.usage ?? null

export const recordLiveCli = (input: {
  store: WorkspaceStore
  runId: string
  segmentId: string
  event: CliEvent
  defaultClaude: boolean
}): boolean => {
  const { store, runId, event } = input
  if (event.type === 'retry') clearRunPreview(store, runId)
  recordProgress(liveCli(store), runId, event)
  if (event.type === 'assistant_preview') {
    const drafts = liveCli(store).drafts
    drafts.set(runId, updatePreview(drafts.get(runId), event))
    return true
  }
  if (event.type !== 'account_usage') return false
  if (input.defaultClaude) {
    const usage = cliUsageSchema.safeParse({
      windows: event.windows,
      observedAt: new Date().toISOString(),
    })

    if (usage.success && usage.data)
      rememberClaudeUsage(liveCli(store), input.segmentId, usage.data)
  }
  return true
}

/** 工具步骤与上下文用量只补充实时展示，原有的活动记录照常写入。 */
const recordProgress = (live: LiveCli, runId: string, event: CliEvent) => {
  if (event.type === 'tool_start' || event.type === 'tool_end')
    live.steps.set(
      runId,
      updateSteps(live.steps.get(runId) ?? emptySteps(), event),
    )
  if (event.type === 'context') live.context.set(runId, event.usedTokens)
}

/** 同一进程可能分别回报 5 小时与 7 天。不同执行之间不拼接账户数据。 */
const rememberClaudeUsage = (
  state: LiveCli,
  segmentId: string,
  usage: CliUsage,
) => {
  const prior =
    state.claudeUsage?.segmentId === segmentId
      ? state.claudeUsage.usage.windows
      : []

  const windows = new Map(
    [...prior, ...usage.windows].map((window) => [window.minutes, window]),
  )

  state.claudeUsage = {
    segmentId,
    usage: {
      ...usage,
      windows: [...windows.values()].sort((a, b) => a.minutes - b.minutes),
    },
  }
}

const updatePreview = (
  previous: Preview | undefined,
  event: Extract<CliEvent, { type: 'assistant_preview' }>,
): Preview => {
  const current = previous ?? {
    text: '',
    truncated: false,
    skipBlock: false,
    boundary: true,
  }

  if (event.mode === 'boundary')
    return { ...current, skipBlock: false, boundary: true }
  const startsBlock = event.mode === 'replace' || current.boundary
  if (current.truncated) return current
  if (startsBlock) return beginBlock(current, event.text)
  if (current.skipBlock) return current
  return appendText(current.text, event.text)
}

const beginBlock = (current: Preview, text: string): Preview => {
  const start = text.trimStart()
  if (!start) return current
  // Structured control responses have a separate, validated UI.
  if (start.startsWith('{') || start.startsWith('['))
    return { ...current, skipBlock: true, boundary: false }
  return appendText(current.text ? current.text + '\n\n' : '', text)
}

const appendText = (current: string, text: string): Preview => {
  const available = textLimit - current.length
  return {
    text: (current + text.slice(0, Math.max(0, available))).slice(0, textLimit),
    truncated: text.length > available,
    skipBlock: false,
    boundary: false,
  }
}
