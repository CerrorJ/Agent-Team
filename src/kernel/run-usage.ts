import type { CliRunStats } from '../cli/types.js'
import { readRunContext } from './live-cli.js'
import { runSchema, type Run } from './business-contracts.js'
import type { RunUsage } from './run-usage-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

const totals = [
  'totalTokens',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
] as const

/**
 * 每段 CLI 进程结束后记入本次执行。Claude 按进程回报，需要累加；
 * Codex 续接时回报的是整段会话的累计值，直接取最新，累加会重复计算。
 */
export const recordRunUsage = (
  store: WorkspaceStore,
  runId: string,
  stats: CliRunStats | undefined,
): void => {
  const contextUsedTokens = readRunContext(store, runId)
  if (!stats && contextUsedTokens === undefined) return
  store.transaction(() => {
    const run = store.get('runs', runId, runSchema)
    store.updateRun({
      ...run,
      version: run.version + 1,
      usage: mergeUsage(run, { ...stats, ...defined({ contextUsedTokens }) }),
    })
  })
}

const mergeUsage = (run: Run, stats: RunUsage): RunUsage => {
  const cumulative = run.roleSnapshot.cli === 'codex'

  const usage: RunUsage = {
    ...run.usage,
    ...defined({
      contextUsedTokens: stats.contextUsedTokens,
      contextWindowTokens: stats.contextWindowTokens,
    }),
  }

  for (const key of totals) {
    const value = stats[key]
    if (value === undefined) continue
    usage[key] = Math.round(value + (cumulative ? 0 : (run.usage?.[key] ?? 0)))
  }
  return usage
}

const defined = (values: RunUsage): RunUsage =>
  Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  )
