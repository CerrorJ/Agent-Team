import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ClaudeAdapter } from '../src/cli/claude-adapter.js'
import { ClaudeTurns } from '../src/cli/claude-turns.js'
import { versionAtLeast } from '../src/cli/cli-version.js'
import { executeWithLiveInput } from '../src/cli/interactive-execution.js'
import type {
  LiveInputState,
  LiveSession,
  SendOutcome,
} from '../src/cli/interactive.js'
import type { RunCliOptions } from '../src/cli/runner.js'
import type { CliEvent } from '../src/cli/types.js'
import type { ServerScript } from './helpers/fake-app-server.js'
import { fakeClaude } from './helpers/fake-claude.js'
import { withDirectory } from './helpers/fake-codex.js'

const begin = [{ started: 0 }, { init: true }, { echo: 0 }]

interface Scene {
  script: ServerScript
  source?: ClaudeAdapter
  options?: Partial<RunCliOptions>
  /** 模型开始后立即依次送入。 */
  supplements?: string[]
  live?: (session: LiveSession) => void
}

const play = async ({
  script,
  source,
  options,
  supplements = [],
  live,
}: Scene) => {
  let played: Awaited<ReturnType<typeof run>> | undefined

  const run = async (cwd: string) => {
    const claude = fakeClaude(cwd, script, source)
    const events: CliEvent[] = []
    const states: string[] = []
    const outcomes: Promise<SendOutcome>[] = []

    const onLiveInput = (state: LiveInputState) => {
      states.push(typeof state === 'string' ? state : 'live')
      if (typeof state === 'string') return
      for (const text of supplements)
        outcomes.push(state.send({ id: text, text }))
      live?.(state)
    }

    const [settled] = await Promise.allSettled([
      executeWithLiveInput({
        adapter: claude.adapter,
        cwd,
        prompt: '开始',
        timeoutMs: 20_000,
        onEvent: (event) => events.push(event),
        onLiveInput,
        ...options,
      }),
    ])

    return {
      events,
      states,
      outcomes: await Promise.all(outcomes),
      texts: claude.texts(),
      controls: claude.controls(),
      received: claude.received(),
      answer: settled.status === 'fulfilled' ? settled.value : undefined,
      error:
        settled.status === 'rejected'
          ? String((settled.reason as Error).message)
          : undefined,
    }
  }

  await withDirectory(async (cwd) => void (played = await run(cwd)))
  return played!
}

test('命令之间的插话并入当前一轮，以回显为送达依据', async () => {
  const played = await play({
    script: {
      'message-0': [...begin, { tool: 'pnpm test' }],
      'message-1': [{ echo: 1 }, { started: 1 }, { result: '按补充完成' }],
    },
    supplements: ['加上说明'],
  })

  assert.equal(played.answer?.answer, '按补充完成')
  assert.equal(played.answer?.sessionId, 'claude-session')
  assert.deepEqual(played.outcomes, ['delivered'])
  assert.deepEqual(played.texts, ['开始', '加上说明'])
  assert.deepEqual(played.states, ['live', 'waiting'])
})

test('最后回答生成时的插话另起一轮：两段回答都保留，统计相加', async () => {
  const played = await play({
    script: {
      'message-0': begin,
      'message-1': [
        { result: '第一段' },
        { started: 1 },
        { init: true },
        { echo: 1 },
        { result: '第二段' },
      ],
    },
    supplements: ['再补一点'],
  })

  assert.equal(played.answer?.answer, '第一段\n\n第二段')
  assert.equal(played.answer?.stats?.turns, 2)
  assert.equal(played.answer?.stats?.inputTokens, 20)
  assert.deepEqual(played.outcomes, ['delivered'])
})

test('停止时先撤回没读到的插话再中断，不会接着处理它', async () => {
  const controller = new AbortController()

  const played = await play({
    script: {
      'message-0': begin,
      'message-1': [{ wait: 0 }],
      cancel_async_message: [{ cancelled: true }],
    },
    supplements: ['来不及读'],
    options: { signal: controller.signal },
    live: () => setTimeout(() => controller.abort(), 100),
  })

  assert.match(played.error!, /执行已取消/)
  assert.deepEqual(played.outcomes, ['rejected'])
  assert.deepEqual(played.controls, [
    'initialize',
    'cancel_async_message',
    'interrupt',
  ])
})

test('提出审批请求时还有插话没读到：立即结束，不让模型继续', async () => {
  const plan = { kind: 'plan', title: '方案', summary: '摘要' }

  const played = await play({
    source: new ClaudeAdapter({
      permission: 'workspace-write',
      humanRequests: true,
    }),
    script: {
      'message-0': begin,
      'message-1': [
        { output: { outcome: plan } },
        { wait: 3_000 },
        { result: '不该继续' },
      ],
    },
    supplements: ['稍等'],
  })

  assert.deepEqual(played.answer?.humanRequest, plan)
  assert.deepEqual(played.outcomes, ['unknown'])
  assert.equal(
    played.received.some((entry) => entry.closed),
    false,
  )
})

test('后台任务没结束时只关闭输入，等它唤起的一轮给出最后结果', async () => {
  const played = await play({
    script: {
      'message-0': [...begin, { background: 1 }, { result: '后台运行中' }],
      end: [
        { background: 0 },
        { wait: 100 },
        { result: '全部完成' },
        { exit: 0 },
      ],
    },
  })

  assert.equal(played.answer?.answer, '全部完成')
  // 机器繁忙时“开始”与结果会同批到达，此时不会先开放插话；关闭输入后则一定不再开放。
  assert.deepEqual(played.states.slice(-2), ['waiting', 'waiting'])
})

test('后台任务期间仍可停止；没有唤起新一轮时按已有结果完成', async () => {
  const controller = new AbortController()
  const background = [...begin, { background: 1 }, { result: '后台运行中' }]

  const stopped = await play({
    script: { 'message-0': background, end: [{ wait: 15_000 }] },
    options: {
      signal: controller.signal,
      onEvent: ({ type }) => {
        if (type === 'result') setTimeout(() => controller.abort(), 100)
      },
    },
  })

  assert.match(stopped.error!, /执行已取消/)
  const quiet = await play({ script: { 'message-0': background } })
  assert.equal(quiet.answer?.answer, '后台运行中')
})

test('中途退出不算成功，未回显的插话无法确认', async () => {
  const played = await play({
    script: { 'message-0': begin, 'message-1': [{ exit: 0 }] },
    supplements: ['可能丢失'],
  })

  assert.ok(played.error)
  assert.deepEqual(played.outcomes, ['unknown'])

  const crashed = await play({
    script: {
      'message-0': begin,
      'message-1': [{ result: '第一段' }, { wait: 50 }, { exit: 3 }],
    },
    supplements: ['还没处理'],
  })

  assert.ok(crashed.error)
})

test('模型没收到任何内容时改用一次性执行', async () => {
  const cases: [string, ServerScript][] = [
    ['unsupported_version', { initialize: [{ version: '2.1.331' }] }],
    ['open_rejected', { initialize: [{ refuse: true }] }],
    ['open_rejected', { initialize: [{ failed: '会话不存在' }] }],
    ['open_unanswered', { initialize: [{ exit: 1 }] }],
  ]

  for (const [reason, script] of cases) {
    const played = await play({ script })
    assert.equal(played.answer?.answer, '由一次性执行完成', reason)
    assert.deepEqual(played.events[0], { type: 'fallback', reason })
    assert.deepEqual(played.texts, [])
    assert.equal(played.states.at(-1), 'unsupported')
  }
})

test('Claude 反过来询问权限时明确拒绝，不让它一直等待', async () => {
  const ask = {
    type: 'control_request',
    request_id: 'ask',
    request: { subtype: 'can_use_tool' },
  }

  const played = await play({
    script: { 'message-0': [...begin, { raw: ask }, { result: '完成' }] },
  })

  const reply = played.received.find((entry) => entry.response)
  assert.equal(reply?.response?.subtype, 'error')
  assert.equal(played.answer?.answer, '完成')
})

test('会话、模型和权限沿用一次性执行的参数，正文只经输入传递', () => {
  const request = { prompt: '机密正文', cwd: '/', sessionId: 's', model: 'm' }
  for (const adapter of [
    new ClaudeAdapter(),
    new ClaudeAdapter({ permission: 'read-only' }),
  ]) {
    const { args, sessionArgs } = adapter.interactivePlan()
    const all = [...args, ...sessionArgs!(request)]
    assert.ok(all.includes('--replay-user-messages'))
    assert.equal(all[all.indexOf('--resume') + 1], 's')
    assert.equal(all[all.indexOf('--model') + 1], 'm')
    assert.equal(all.includes('机密正文'), false)
    const { sessionId: _none, ...fresh } = request
    assert.equal(sessionArgs!(fresh).includes('--resume'), false)
  }
})

test('后台唤起的一轮以最后结果为准；认不出的版本不使用', () => {
  const turns = new ClaudeTurns()
  turns.merge({ type: 'result', answer: '一' }, false)
  const last = turns.merge({ type: 'result', answer: '二' }, false)
  assert.equal(last.answer, '二')
  assert.equal(versionAtLeast('2.1.332', [2, 1, 332]), true)
  assert.equal(versionAtLeast('2.2.0', [2, 1, 332]), true)
  assert.equal(versionAtLeast('undefined', [2, 1, 332]), false)
})
