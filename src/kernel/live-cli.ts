import type { CliEvent } from '../cli/types.js'
import { runSchema } from './business-contracts.js'
import {
  cliUsageSchema,
  type CliUsage,
  type RunPreview,
} from './live-cli-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

interface Preview extends RunPreview {
  skipBlock: boolean
  boundary: boolean
}

interface LiveCli {
  drafts: Map<string, Preview>
  claudeUsage?: CliUsage
}

const ephemeral = new WeakMap<WorkspaceStore, LiveCli>()
const textLimit = 24_000

const liveCli = (store: WorkspaceStore): LiveCli => {
  const current = ephemeral.get(store)
  if (current) return current
  const state = { drafts: new Map<string, Preview>() }
  ephemeral.set(store, state)
  return state
}

export const readRunPreview = (
  store: WorkspaceStore,
  id: string,
): RunPreview | null => {
  const run = store.get('runs', id, runSchema)
  const preview = liveCli(store).drafts.get(id)
  if (run.status !== 'running' || !preview?.text.trim()) return null
  return { text: preview.text, truncated: preview.truncated }
}

export const clearRunPreview = (store: WorkspaceStore, id: string) => {
  liveCli(store).drafts.delete(id)
}

export const readClaudeUsage = (store: WorkspaceStore): CliUsage | null =>
  liveCli(store).claudeUsage ?? null

export const recordLiveCli = (input: {
  store: WorkspaceStore
  runId: string
  event: CliEvent
  defaultClaude: boolean
}): boolean => {
  const { store, runId, event } = input
  if (event.type === 'retry') clearRunPreview(store, runId)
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

    if (usage.success && usage.data) liveCli(store).claudeUsage = usage.data
  }
  return true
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
