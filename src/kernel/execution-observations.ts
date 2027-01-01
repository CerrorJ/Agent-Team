import type { Observation } from '../cli/interactive.js'
import type { CliEvent } from '../cli/types.js'
import { runWorkspaceMode } from './run-workspace.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { projectSchema, runSchema, type Run } from './business-contracts.js'
import type { ExecutionObservation } from './activity-contracts.js'
import type { RunPreview } from './live-cli-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { activityDetail } from './activity-detail.js'

const sessions = new WeakMap<WorkspaceStore, Map<string, Segment>>()

const protocols = {
  claude: 'stream-json',
  agy: 'acp',
  codex: 'app-server',
} as const

type Preview = Pick<RunPreview, 'plan' | 'diff' | 'workers' | 'execution'>

// 每段单独计时，进程重试不复用前一次连接的模型、计划和差异。
const hasText = (event: Extract<CliEvent, { type: 'assistant_preview' }>) =>
  event.mode !== 'boundary' && !!event.text.trim()

class Segment {
  readonly started = performance.now()
  execution: ExecutionObservation
  preview: Preview = {}
  private readonly workers = new Map<string, string>()
  constructor(
    readonly run: Run,
    resumed: boolean,
  ) {
    this.execution = { mode: protocols[run.roleSnapshot.cli], resumed }
  }
  elapsed() {
    return Math.round(performance.now() - this.started)
  }
  spawn() {
    const { mode, resumed, fallback, missingFiles } = this.execution
    this.execution = {
      mode,
      resumed,
      ...(missingFiles ? { missingFiles } : {}),
      ...(fallback ? { fallback } : {}),
      spawnMs: this.elapsed(),
    }
    this.preview = { execution: this.execution }
    this.workers.clear()
  }
  observe = (event: Observation) => {
    switch (event.kind) {
      case 'threadEffort':
        if (/^[a-z][a-z0-9_-]{0,31}$/.test(event.effort))
          this.execution.threadEffort = event.effort
        break
      case 'handshake':
        this.execution.handshakeMs = this.elapsed()
        break
      case 'plan':
        this.preview.plan = event.items
          .slice(0, 24)
          .map((line) => line.slice(0, 240))
        break
      case 'diff':
        this.preview.diff =
          event.text.length > 12000
            ? event.text.slice(0, 11998) + '\n…'
            : event.text
        break
      case 'worker':
        this.worker(event)
        break
    }
  }
  private worker(event: Extract<Observation, { kind: 'worker' }>) {
    if (this.workers.size >= 128 && !this.workers.has(event.id)) return
    this.workers.set(event.id, event.state)

    const running = [...this.workers.values()].filter(
      (v) => v === 'running',
    ).length

    this.preview.workers = { running, ended: this.workers.size - running }
  }
  event = (event: CliEvent) => {
    const summary = this.execution
    switch (event.type) {
      case 'session':
        summary.sessionMs ??= this.elapsed()
        break
      case 'assistant_preview':
        if (hasText(event)) summary.firstTextMs ??= this.elapsed()
        break
      case 'tool_start':
        summary.firstToolMs ??= this.elapsed()
        break
      case 'fallback':
        summary.fallback = event.reason.slice(0, 64)
        break
      case 'model':
        this.model(event)
        break
    }
  }
  private model(event: Extract<CliEvent, { type: 'model' }>) {
    if (event.source === 'configured' && this.execution.source === 'reported')
      return
    if (!/^[\w.:/@+-]{1,200}$/.test(event.model)) return

    const name = activityDetail({
      type: 'tool_start',
      toolName: 'model',
      toolUseId: '',
      label: '',
      detail: event.model,
    })

    if (!name) return
    this.execution.model = name
    this.execution.source = event.source
  }
}

export const startObservation = (
  store: WorkspaceStore,
  run: Run,
  resumed: boolean,
) => {
  const map = sessions.get(store) ?? new Map<string, Segment>()
  sessions.set(store, map)
  const segment = new Segment(run, resumed)
  const missing = missingFiles(store, run)
  if (missing.length) segment.execution.missingFiles = missing
  map.set(run.id, segment)
  return segment
}
export const liveObservation = (store: WorkspaceStore, id: string) =>
  sessions.get(store)?.get(id)?.preview
export const endObservation = (store: WorkspaceStore, id: string) => {
  const segment = sessions.get(store)?.get(id)
  sessions.get(store)?.delete(id)
  if (!segment?.preview.execution) return
  const execution = { ...segment.execution, totalMs: segment.elapsed() }
  // 记录统计失败不能改变已经提交的执行结果，也不能触发任务重试。
  try {
    store.transaction(() =>
      store.event('run.activity', {
        id,
        version: store.get('runs', id, runSchema).version,
        label: 'execution_summary',
        execution,
      }),
    )
  } catch {
    /* 不以观测故障覆盖原执行结果。 */
  }
}

// 只比较约定文件是否存在，既不复制设置也不读取内容。
const missingFiles = (store: WorkspaceStore, run: Run) => {
  if (runWorkspaceMode(run) !== 'isolated') return []
  const project = store.get('projects', run.projectId, projectSchema)

  const files = [
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
    '.claude/settings.local.json',
    '.codex/config.toml',
  ]

  return files.filter(
    (file) =>
      existsSync(join(project.repositoryPath, file)) &&
      !existsSync(join(run.workDirectory, file)),
  )
}

export const recordToolLoad = (
  store: WorkspaceStore,
  id: string,
  ms: number,
) => {
  const segment = sessions.get(store)?.get(id)
  if (segment && Number.isSafeInteger(ms) && ms >= 0 && ms <= 1800000)
    segment.execution.toolLoadMs ??= ms
}
