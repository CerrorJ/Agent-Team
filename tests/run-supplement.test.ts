import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import {
  configuredInteractiveClis,
  createLiveInput,
  executeCli,
} from '../src/app/cli-execution.js'
import {
  SupplementHistory,
  supplementActiveRun,
  type SupplementRequest,
} from '../src/app/run-supplement.js'
import { ClaudeAdapter } from '../src/cli/claude-adapter.js'
import { CodexAdapter } from '../src/cli/codex-adapter.js'
import type { CliEvent } from '../src/cli/types.js'
import {
  endActiveRun,
  requestTaskAbort,
  type ActiveRun,
} from '../src/core/task-abort.js'
import {
  answering,
  fakeAppServer,
  type ServerScript,
} from './helpers/fake-app-server.js'
import { approvalInput, withDirectory } from './helpers/fake-codex.js'

// 测试进程用标准输出向 node:test 汇报；机器繁忙时，混入的日志会让汇报无法解析。
mock.method(console, 'log', () => undefined)

const saved = process.env.CLI_INTERACTIVE
beforeEach(() => void (process.env.CLI_INTERACTIVE = 'codex'))
afterEach(() => {
  if (saved === undefined) delete process.env.CLI_INTERACTIVE
  else process.env.CLI_INTERACTIVE = saved
})

/** 模型开始后一直工作，收到补充才给出回答。 */
const untilSupplement: ServerScript = {
  'turn/start': [{ started: true }],
  'turn/steer': [
    { reply: {} },
    { echo: true },
    { answer: ['reply', '已按补充完成'] },
    { end: 'completed' },
  ],
}

const fakeBot = (broken: { update?: boolean } = {}) => {
  const replies: string[] = []
  const cards: string[] = []
  const show = (card: unknown) => void cards.push(JSON.stringify(card))
  return {
    replies,
    cards,
    bot: {
      reply: async (_: string, text: string) => {
        replies.push(text)
        return 'reply'
      },
      replyCard: async (_: string, card: unknown) => {
        show(card)
        return 'card'
      },
      updateCard: async (_: string, card: unknown) => {
        if (broken.update) throw new Error('飞书不可用')
        show(card)
      },
    } satisfies SupplementRequest['bot'],
  }
}

/** 与入口相同：登记执行、启动 CLI、结束后撤销登记。 */
const task = (cwd: string, script: ServerScript, broken = {}) => {
  // 飞书服务的适配器没有策略对象。
  const server = fakeAppServer(cwd, script, undefined, new CodexAdapter())
  const feishu = fakeBot(broken)
  const activeRuns = new Map<string, ActiveRun>()
  const history = new SupplementHistory()
  const events: CliEvent[] = []

  const run: ActiveRun = {
    controller: new AbortController(),
    ownerOpenId: 'owner',
    ownerUnionId: 'owner-union',
    liveInput: createLiveInput(server.adapter),
  }

  activeRuns.set('session', run)

  const start = () =>
    executeCli(
      server.adapter,
      '开始',
      cwd,
      undefined,
      run,
      ['request_approval'],
      (event) => void events.push(event),
      { OPENAI_BASE_URL: `https://fixture.invalid/${cwd}` },
    ).finally(() => endActiveRun(activeRuns, 'session', run))

  const say = (
    text: string,
    messageId = 'om_1',
    sender: Partial<SupplementRequest['msg']> = {},
  ) =>
    supplementActiveRun({
      run: activeRuns.get('session'),
      botId: 'developer',
      bot: feishu.bot,
      msg: {
        messageId,
        senderType: 'user',
        senderOpenId: 'owner',
        senderUnionId: 'owner-union',
        ...sender,
      },
      text,
      replyInThread: true,
      history,
    })

  return { server, run, activeRuns, history, events, start, say, ...feishu }
}

const until = async (ready: () => boolean) => {
  while (!ready()) await new Promise((done) => setTimeout(done, 5))
}

test('执行中的话题消息送给正在工作的模型，并用同一张卡片报告结果', async () => {
  await withDirectory(async (cwd) => {
    const opened = { thread: { id: 'thread-1' }, model: 'gpt-used' }

    const { server, history, events, start, say, cards, replies } = task(cwd, {
      ...untilSupplement,
      'thread/start': [{ reply: opened }],
    })

    // 模型还没开始：先收下，开始后送入。
    assert.equal(await say('改用中文'), true)
    const result = await start()
    assert.equal(result.answer, '已按补充完成')
    await until(() => cards.length === 2)
    assert.match(cards[0]!, /正在转给执行中的任务/)
    assert.match(cards[1]!, /已送达/)
    assert.deepEqual(replies, [])

    const { clientUserMessageId, input } =
      server.calls('turn/steer')[0]!.params!

    assert.equal(clientUserMessageId, 'om_1')
    assert.match(JSON.stringify(input), /不能代替审批.*改用中文/)
    assert.equal(server.execUsed(), false)
    // 任务卡片用它显示模型名。
    assert.deepEqual(events[0], {
      type: 'model',
      model: 'gpt-used',
      source: 'reported',
    })
    // 重推的同一条消息由入口忽略；另一个 bot 收到的同一条消息不受影响。
    assert.equal(history.has('developer', 'om_1'), true)
    assert.equal(history.has('reviewer', 'om_1'), false)
  })
})

test('多条补充按收到的顺序送入', async () => {
  await withDirectory(async (cwd) => {
    const { server, start, say } = task(cwd, {
      'turn/start': [
        { started: true },
        { wait: 200 },
        { answer: ['a', '完成'] },
        { end: 'completed' },
      ],
    })

    await say('第一条', 'om_1')
    await say('第二条', 'om_2')
    await start()
    assert.deepEqual(
      server
        .calls('turn/steer')
        .map(({ params }) => params!.clientUserMessageId),
      ['om_1', 'om_2'],
    )
  })
})

test('没有送达时明确告诉用户，不会自动再执行', async () => {
  await withDirectory(async (cwd) => {
    const refused = task(cwd, {
      'turn/start': [{ started: true }],
      'turn/steer': [
        { refuse: 'no active turn to steer' },
        { answer: ['a', '完成'] },
        { end: 'completed' },
      ],
    })

    await refused.say('太晚了')
    assert.equal((await refused.start()).answer, '完成')
    await until(() => refused.cards.length === 2)
    assert.match(refused.cards[1]!, /没有送达/)
    assert.equal(refused.server.starts().length, 1)
  })
})

test('任务收尾期间收到的补充在任务结束时报告没有送达', async () => {
  const { run, activeRuns, say, cards } = task('/unused', {})
  await say('收尾时发来')
  endActiveRun(activeRuns, 'session', run)
  await until(() => cards.length === 2)
  assert.match(cards[1]!, /没有送达/)
  assert.equal(await say('已经结束', 'om_2'), false)
})

test('双向执行没能开始时改用 exec，补充报告没有送达，之后不再接收', async () => {
  await withDirectory(async (cwd) => {
    const { server, run, events, start, say, cards } = task(cwd, {
      initialize: [{ reply: { userAgent: 'agent_team/0.100.0 (Test)' } }],
    })

    await say('改用中文')
    assert.equal((await start()).answer, '由 exec 完成')
    assert.equal(server.execUsed(), true)
    assert.ok(events.some((event) => event.type === 'fallback'))
    await until(() => cards.length === 2)
    assert.match(cards[1]!, /没有送达/)
    assert.equal(run.liveInput!.accepting, false)
  })
})

test('停止按钮先请求中断；途中的补充有明确结论', async () => {
  await withDirectory(async (cwd) => {
    const { server, activeRuns, start, say, cards } = task(cwd, {
      'turn/start': [{ started: true }],
      'turn/steer': [{ reply: {} }],
    })

    const result = start()
    result.catch(() => undefined)
    await say('来得及吗')
    await until(() => server.calls('turn/steer').length === 1)
    assert.equal(requestTaskAbort(activeRuns, 'session', 'owner'), 'stopped')
    await assert.rejects(result, /执行已取消/)
    assert.equal(server.calls('turn/interrupt').length, 1)
    await until(() => cards.length === 2)
    assert.match(cards[1]!, /没有送达|无法确认/)
  })
})

test('审批工具一出现就结束本段，并把请求交给飞书', async () => {
  await withDirectory(async (cwd) => {
    const { start } = task(cwd, {
      'turn/start': [
        { started: true },
        {
          notify: [
            'item/started',
            {
              item: {
                type: 'mcpToolCall',
                id: 'request',
                server: 'agent_team',
                tool: 'request_approval',
                arguments: approvalInput,
                status: 'inProgress',
              },
            },
          ],
        },
      ],
    })

    const result = await start()
    assert.equal(result.sessionId, 'thread-1')
    assert.deepEqual(result.toolCalls, [
      {
        toolUseId: 'request',
        toolName: 'request_approval',
        input: approvalInput,
      },
    ])
  })
})

test('只接收任务发起人的文字；其他 bot 的派活仍按原来的方式处理', async () => {
  const { say, replies, cards } = task('/unused', {})
  const other = { senderOpenId: 'other', senderUnionId: 'other-union' }
  assert.equal(await say('我也说一句', 'om_1', other), true)
  assert.match(replies[0]!, /只有任务发起人/)
  assert.equal(await say('', 'om_2'), true)
  assert.match(replies[1]!, /只能补充文字/)
  assert.equal(await say('派活', 'om_3', { senderType: 'app' }), false)
  assert.equal(cards.length, 0)
  // 同一个人在另一个飞书应用下 openId 不同。
  assert.equal(await say('是我', 'om_4', { senderOpenId: 'elsewhere' }), true)
  await until(() => cards.length === 1)
})

test('卡片更新失败时改发文字，不让用户误以为已经送到', async () => {
  const { run, activeRuns, say, replies } = task(
    '/unused',
    {},
    { update: true },
  )

  await say('补充')
  endActiveRun(activeRuns, 'session', run)
  await until(() => replies.length === 1)
  assert.match(replies[0]!, /没有送达/)
})

test('撤销登记只影响自己的执行', () => {
  const first: ActiveRun = {
    controller: new AbortController(),
    ownerOpenId: 'owner',
  }

  const second = { ...first }
  const activeRuns = new Map([['session', second]])
  endActiveRun(activeRuns, 'session', first)
  assert.equal(activeRuns.get('session'), second)
})

test('默认关闭；打开后也只有 Codex 接收补充，写错名称时报错', async () => {
  assert.equal(createLiveInput(new CodexAdapter()).accepting, true)
  assert.equal(createLiveInput(new ClaudeAdapter()).accepting, false)
  process.env.CLI_INTERACTIVE = 'codex,gemini'
  assert.throws(configuredInteractiveClis, /CLI_INTERACTIVE=codex,gemini 无效/)
  delete process.env.CLI_INTERACTIVE
  assert.deepEqual(configuredInteractiveClis(), [])
  await withDirectory(async (cwd) => {
    const { server, start, say } = task(cwd, answering('不会用到'))
    assert.equal(await say('补充'), false)
    assert.equal((await start()).answer, '由 exec 完成')
    assert.equal(server.starts().length, 0)
  })
})
