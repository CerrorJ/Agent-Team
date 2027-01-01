import {
  validAnswers,
  type AskQuestions,
  type NativeQuestions,
} from '../cli/native-questions.js'
import { randomUUID, createHash } from 'node:crypto'
import type { WorkspaceStore } from './workspace-store.js'
import { runSchema } from './business-contracts.js'
import {
  nativeRequestSchema,
  type NativeRequest,
  type NativeResolve,
} from './native-request-contracts.js'
import type { NativeOperation, NativePrompt } from '../cli/interactive.js'

type Reply = boolean | string[][]
interface Entry {
  view: NativeRequest
  signal: AbortSignal
  settle: (allow: Reply) => void
}

/** 仅保留在当前内核实例。原生连接不能在重启后重建，事件只含摘要。 */
const tables = new WeakMap<WorkspaceStore, Map<string, Entry>>()

const table = (store: WorkspaceStore) => {
  let entries = tables.get(store)
  if (!entries) {
    entries = new Map()
    tables.set(store, entries)
  }
  return entries
}

export const pendingNative = (store: WorkspaceStore) =>
  Array.from(table(store).values(), (item) => item.view)

const record = (store: WorkspaceStore, view: NativeRequest, label: string) => {
  const run = store.get('runs', view.runId, runSchema)
  const digest = createHash('sha256').update(JSON.stringify(view)).digest('hex')
  store.event('run.activity', {
    id: run.id,
    version: run.version,
    label: 'native:' + label,
    requestId: view.id,
    segmentId: view.segmentId,
    digest,
  })
}

export const askNative =
  (store: WorkspaceStore, runId: string, segmentId: string): NativePrompt =>
  async (operation, signal) =>
    (await request({ store, runId, segmentId }, operation, signal)) === true

export const askQuestions =
  (store: WorkspaceStore, runId: string, segmentId: string): AskQuestions =>
  async (questions, signal) => {
    const reply = await request(
      { store, runId, segmentId },
      { questions, tool: 'question', detail: 'question' },
      signal,
    )

    return Array.isArray(reply) ? reply : null
  }

const request = (
  {
    store,
    runId,
    segmentId,
  }: { store: WorkspaceStore; runId: string; segmentId: string },
  operation: NativeOperation & { questions?: NativeQuestions },
  signal: AbortSignal,
): Promise<Reply> => {
  if (signal.aborted || table(store).size >= 32) return Promise.resolve(false)
  const run = store.get('runs', runId, runSchema)
  if (run.status !== 'running' || !run.nativeApproval)
    return Promise.resolve(false)

  const view = nativeRequestSchema.parse({
    runId,
    segmentId,
    id: randomUUID(),
    ...operation,
    expiresAt: new Date(Date.now() + 120000).toISOString(),
  })

  store.transaction(() => record(store, view, 'pending'))
  return new Promise<Reply>((resolve) => {
    const settle = (allow: Reply) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      table(store).delete(view.id)
      resolve(allow)
    }

    const cancel = () => {
      settle(false)
      try {
        store.transaction(() => record(store, view, 'cancelled'))
      } catch {
        /* 连接已撤销，不能因日志失败重新授予权限。 */
      }
    }

    const timer = setTimeout(cancel, 120000)
    signal.addEventListener('abort', cancel, { once: true })
    table(store).set(view.id, { view, signal, settle })
  })
}

/** 先在幂等账本事务内核对并写入决定，提交成功后才可向原连接回送。 */
export const decideNative = (
  store: WorkspaceStore,
  cmd: NativeResolve,
  actor: import('./human-contracts.js').HumanActor,
) => {
  if (actor.channel !== 'desktop') throw new Error('VALIDATION_FAILED')
  const item = table(store).get(cmd.requestId)
  if (
    !item ||
    item.signal.aborted ||
    item.view.runId !== cmd.runId ||
    Date.parse(item.view.expiresAt) <= Date.now()
  )
    throw new Error('STALE_RUN')
  const run = store.get('runs', cmd.runId, runSchema)
  if (run.status !== 'running' || run.processState !== 'active')
    throw new Error('STALE_RUN')

  const segment = store.database
    .prepare(
      'SELECT id FROM execution_segments WHERE run_id=? AND ended_at IS NULL',
    )
    .get(cmd.runId)

  if (segment?.id !== item.view.segmentId) throw new Error('STALE_RUN')
  validateReply(item.view, cmd)
  record(store, item.view, cmd.decision)
  return { id: cmd.requestId }
}

export const deliverNative = (store: WorkspaceStore, cmd: NativeResolve) => {
  const entry = table(store).get(cmd.requestId)

  if (!entry) return
  if (entry.signal.aborted || Date.parse(entry.view.expiresAt) <= Date.now())
    return entry.settle(false)
  entry.settle(
    cmd.decision === 'answer'
      ? (cmd.answers ?? false)
      : cmd.decision === 'allow-once',
  )
}

const validateReply = (view: NativeRequest, cmd: NativeResolve) => {
  const { decision, answers } = cmd
  if (view.questions) {
    if (decision === 'skip' && !answers) return
    if (
      decision === 'answer' &&
      answers &&
      validAnswers(view.questions, answers)
    )
      return
  } else if (!answers && (decision === 'allow-once' || decision === 'deny'))
    return
  throw new Error('VALIDATION_FAILED')
}
