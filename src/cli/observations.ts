import type { ConnectionHost } from './interactive.js'
import { isRecord } from './json-rpc-client.js'

type Observe = ConnectionHost['observe']
type Fields = Record<string, unknown>

// 只接受每家协议的展示字段，忽略推理、子任务正文和工具原始参数。
const plan = (observe: Observe, entries: unknown, key: string) => {
  if (!observe || !Array.isArray(entries)) return

  const items = entries
    .slice(0, 24)
    .filter(isRecord)
    .flatMap((item) => {
      const text = item[key]
      if (typeof text !== 'string') return []

      const status =
        typeof item.status === 'string' ? item.status.slice(0, 24) : ''

      return [(status + ' ' + text.slice(0, 210)).trim()]
    })

  if (entries.length > 24) items.splice(23, 1, '…')
  observe({ kind: 'plan', items })
}

const worker = (observe: Observe, id: unknown, running: boolean) => {
  if (typeof id === 'string' && id)
    observe?.({
      kind: 'worker',
      id: id.slice(0, 160),
      state: running ? 'running' : 'ended',
    })
}

export const codexObservation = (
  observe: Observe,
  method: string,
  data: Fields,
) => {
  if (!observe) return
  if (method === 'turn/plan/updated') plan(observe, data.plan, 'step')
  if (method === 'turn/diff/updated' && typeof data.diff === 'string')
    observe({ kind: 'diff', text: data.diff })
  if (!isRecord(data.item) || data.item.type !== 'collabAgentToolCall') return
  if (method === 'item/started' || method === 'item/completed')
    worker(observe, data.item.id, method === 'item/started')
}
export const agyObservation = (observe: Observe, data: Fields) => {
  if (data.sessionUpdate === 'plan') plan(observe, data.entries, 'content')
  if (
    !observe ||
    !['tool_call', 'tool_call_update'].includes(String(data.sessionUpdate))
  )
    return
  if (!Array.isArray(data.content)) return
  for (const change of data.content.slice(0, 8)) {
    if (
      !isRecord(change) ||
      change.type !== 'diff' ||
      typeof change.newText !== 'string'
    )
      continue

    const before =
      typeof change.oldText === 'string' ? change.oldText.slice(0, 5500) : ''

    const path =
      typeof change.path === 'string' ? change.path.slice(0, 240) : ''

    observe({
      kind: 'diff',
      text:
        path +
        '\n- ' +
        before.replaceAll('\n', '\n- ') +
        '\n+ ' +
        change.newText.slice(0, 5500).replaceAll('\n', '\n+ ') +
        (change.newText.length > 5500 || before.length === 5500 ? '\n…' : ''),
    })
  }
}
export const claudeObservation = (observe: Observe, data: Fields) => {
  if (!observe || data.parent_tool_use_id) return
  if (data.type === 'system' && data.subtype === 'task_started')
    worker(observe, data.task_id, true)
  if (data.type === 'system' && data.subtype === 'task_notification')
    worker(observe, data.task_id, false)
  if (
    data.type !== 'assistant' ||
    !isRecord(data.message) ||
    !Array.isArray(data.message.content)
  )
    return
  for (const item of data.message.content.slice(0, 64)) {
    if (
      !isRecord(item) ||
      item.type !== 'tool_use' ||
      item.name !== 'TodoWrite'
    )
      continue
    if (isRecord(item.input)) plan(observe, item.input.todos, 'content')
  }
}
