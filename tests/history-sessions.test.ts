import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClaudeAdapter } from '../src/cli/claude-adapter.js'
import {
  listNativeCliSessions,
  type ListNativeCliSessionsOptions,
} from '../src/cli/native-sessions.js'
import type { CliSessionSummary } from '../src/cli/types.js'
import { cliSessionsSchema } from '../src/kernel/conversation-session-contracts.js'
import {
  answers,
  appToolFixture,
  type Step,
} from './helpers/app-tool-fixture.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'

const summary = (
  title: string,
  fields: Partial<CliSessionSummary> = {},
): CliSessionSummary => ({
  id: randomUUID(),
  title,
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...fields,
})

const historyFixture = async (steps: Step[], found: CliSessionSummary[]) => {
  const queries: ListNativeCliSessionsOptions[] = []

  const fixture = await appToolFixture(steps, {
    sessions: {
      list: async (options) => {
        queries.push(options)
        return found
      },
      compact: async () => assert.fail('不应整理'),
    },
  })

  const list = async () => {
    const response = await fixture.kernel.dispatch({
      protocolVersion: 1,
      requestId: randomUUID(),
      method: 'workspace.cliSessions',
      input: { projectId: fixture.projectId, cli: 'codex' },
    })

    if (response.status === 'rejected') throw new Error(response.error.code)
    return cliSessionsSchema.parse(response.result)
  }

  return { ...fixture, queries, list }
}

test('列出项目目录的历史会话，说明无法续接的服务，接过的不再出现', async () => {
  const usable = summary('改登录页', { provider: 'openai' })
  const other = summary('私有服务', { provider: 'chatgpt-http' })

  const f = await historyFixture(
    [answers('接上了', usable.id)],
    [usable, other],
  )

  try {
    assert.deepEqual(await f.list(), [
      { id: usable.id, title: '改登录页', updatedAt: usable.updatedAt },
      {
        id: other.id,
        title: '私有服务',
        updatedAt: other.updatedAt,
        incompatibleProvider: 'chatgpt-http',
      },
    ])
    assert.equal(f.queries[0]!.allProviders, true)
    assert.equal(f.queries[0]!.cwd, join(f.directory, 'repository'))

    const historySession = { id: usable.id, title: usable.title }
    const roleId = await f.saveRole()
    const taskId = await f.openTask(roleId, { historySession })
    await assert.rejects(
      f.openTask(roleId, { historySession }),
      /HISTORY_SESSION_IN_USE/,
    )
    const run = await f.settled(await f.start(taskId))
    assert.equal(run.status, 'succeeded')
    assert.equal(run.historySessionId, usable.id)
    assert.equal(f.calls[0]!.sessionId, usable.id)
    assert.match(f.calls[0]!.prompt, /承接当前会话里已有的内容/)
    assert.match(f.calls[0]!.prompt, /独立副本/)
    assert.deepEqual(
      (await f.list()).map((item) => item.id),
      [other.id],
    )
  } finally {
    await f.cleanup()
  }
})

test('首次执行没能打开会话时，重试仍接历史会话；打开过之后按普通对话续接', async () => {
  const id = randomUUID()

  const observed: Step = ({ onEvent }) => {
    onEvent?.({ type: 'session', sessionId: id })
    return { answer: '好了', sessionId: id }
  }

  const f = await historyFixture(
    [
      () => {
        throw new Error('网络中断')
      },
      observed,
      observed,
    ],
    [],
  )

  try {
    const taskId = await f.openTask(await f.saveRole(), {
      historySession: { id, title: '旧会话' },
    })

    assert.equal((await f.settled(await f.start(taskId))).status, 'failed')
    const second = await f.settled(await f.start(taskId))
    assert.equal(second.historySessionId, id)
    assert.equal(f.calls[1]!.sessionId, id)

    await f.command({
      type: 'task.updateRunInput',
      taskId,
      expectedVersion: (await f.task(taskId)).version,
      supplement: { id: randomUUID(), text: '继续' },
    })
    const third = await f.settled(await f.start(taskId))
    assert.equal(third.historySessionId, undefined)
    assert.equal(third.resume?.sessionId, id)
    assert.doesNotMatch(f.calls[2]!.prompt, /独立副本/)
  } finally {
    await f.cleanup()
  }
})

test('Claude 会话从最近的读起，超长文件只读两端仍能取到标题', async () => {
  const temporary = ownedTempDirectory('linepin-claude-history-')
  const cwd = 'C:\\work\\demo'
  const directory = join(temporary.directory, 'projects', 'C--work-demo')
  mkdirSync(directory, { recursive: true })
  const line = (value: object) => `${JSON.stringify(value)}\n`

  const save = (name: string, body: string, day: number) => {
    const file = join(directory, `${name}.jsonl`)
    writeFileSync(file, body)
    utimesSync(file, day, Date.UTC(2026, 0, day) / 1000)
  }

  const row = (sessionId: string, content: string) =>
    line({ type: 'user', sessionId, cwd, message: { content } })

  save('old', row('old', '最早的会话'), 1)
  save('elsewhere', line({ sessionId: 'elsewhere', cwd: 'C:\\other' }), 4)
  save(
    'long',
    row('long', '首条消息') +
      line({ type: 'padding', text: 'x'.repeat(3 * 1024 * 1024) }) +
      line({ type: 'ai-title', aiTitle: '整理后的标题' }),
    3,
  )
  save('recent', row('recent', '中间的会话'), 2)

  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = temporary.directory
  try {
    const found = await listNativeCliSessions({
      adapter: new ClaudeAdapter(),
      cwd,
      limit: 2,
    })

    assert.deepEqual(
      found.map(({ id, title }) => ({ id, title })),
      [
        { id: 'long', title: '整理后的标题' },
        { id: 'recent', title: '中间的会话' },
      ],
    )
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    temporary.remove()
  }
})
