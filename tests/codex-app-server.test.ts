import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { test } from 'node:test'
import { CodexAdapter } from '../src/cli/codex-adapter.js'
import { isSupportedCodex } from '../src/cli/codex-thread.js'
import { ProviderCliError, type RunCliOptions } from '../src/cli/runner.js'
import type { CliEvent } from '../src/cli/types.js'
import { createCliExecution } from '../src/cli/interactive-execution.js'
import { parseStartOptions } from '../src/kernel/start-options.js'
import {
  answering,
  fakeAppServer,
  type ServerScript,
} from './helpers/fake-app-server.js'
import { approvalInput, withDirectory } from './helpers/fake-codex.js'

const execute = createCliExecution(['codex'])

type Server = ReturnType<typeof fakeAppServer>

const run = (
  cwd: string,
  server: Server,
  options: Partial<RunCliOptions> = {},
) =>
  execute({
    adapter: server.adapter,
    cwd,
    prompt: '首条消息',
    env: { OPENAI_BASE_URL: `https://fixture.invalid/${cwd}` },
    stopToolNames: ['request_approval'],
    ...options,
  })

const withServer = (
  script: ServerScript,
  action: (server: Server, cwd: string) => Promise<void>,
) => withDirectory((cwd) => action(fakeAppServer(cwd, script), cwd))

const toolItem = (status: string, failed = false) => ({
  item: {
    type: 'mcpToolCall',
    id: 'request',
    server: 'agent_team',
    tool: 'request_approval',
    arguments: approvalInput,
    status,
    result: failed ? null : { content: [] },
    error: null,
  },
})

const gone = (pid: number) => assert.throws(() => process.kill(pid, 0), /ESRCH/)

test('新会话：完成握手后开会话并送入首条消息，结束即关闭进程', async () => {
  await withServer(answering('完成'), async (server, cwd) => {
    let pid = 0
    const states: unknown[] = []

    const result = await run(cwd, server, {
      env: { OPENAI_MODEL: 'chosen', CODEX_REASONING_EFFORT: 'high' },
      onProcessStart: (value) => (pid = value),
      onLiveInput: (state) => states.push(state),
    })

    assert.equal(result.answer, '完成')
    assert.equal(result.sessionId, 'thread-1')
    assert.deepEqual(
      server.received().flatMap((entry) => entry.method ?? []),
      ['initialize', 'initialized', 'thread/start', 'turn/start'],
    )

    const opened = server.calls('thread/start')[0]!.params!
    assert.equal(opened.model, 'chosen')
    assert.equal(opened.approvalPolicy, 'never')
    assert.equal(opened.sandbox, 'danger-full-access')
    // 传入 cwd 会让 Codex 把目录写进用户的信任配置；目录由进程自身决定。
    assert.equal('cwd' in opened, false)
    assert.equal(realpathSync(server.starts()[0]!.cwd!), realpathSync(cwd))
    assert.deepEqual(server.calls('turn/start')[0]!.params, {
      threadId: 'thread-1',
      input: [{ type: 'text', text: '首条消息' }],
      effort: 'high',
    })

    const { capabilities } = server.calls('initialize')[0]!.params!
    assert.equal(
      'experimentalApi' in (capabilities as Record<string, unknown>),
      false,
    )
    assert.equal(states.at(-1), 'waiting')
    assert.equal(server.execUsed(), false)
    gone(pid)
  })
})

test('续接：传入当前目录；没有指定模型时使用 CLI 默认值而不是旧会话的模型', async () => {
  await withServer(answering('继续'), async (server, cwd) => {
    const result = await run(cwd, server, { sessionId: 'old-session' })
    const resumed = server.calls('thread/resume')[0]!.params!
    assert.equal(result.sessionId, 'old-session')
    assert.equal(resumed.threadId, 'old-session')
    assert.equal(resumed.cwd, cwd)
    assert.equal(resumed.model, 'configured-model')
    assert.equal(server.calls('thread/start').length, 0)
  })
})

test('续接：配置里也没有模型时取列表中的默认模型；已指定时不查询', async () => {
  const listed = {
    ...answering('继续'),
    'config/read': [{ reply: { config: { model: null } } }],
    'model/list': [
      {
        reply: {
          data: [{ model: 'other' }, { model: 'preferred', isDefault: true }],
        },
      },
    ],
  }

  await withServer(listed, async (server, cwd) => {
    await run(cwd, server, { sessionId: 'old' })
    assert.equal(server.calls('thread/resume')[0]!.params!.model, 'preferred')
  })
  await withServer(listed, async (server, cwd) => {
    await run(cwd, server, {
      sessionId: 'old',
      env: { OPENAI_MODEL: 'chosen' },
    })
    assert.equal(server.calls('thread/resume')[0]!.params!.model, 'chosen')
    assert.equal(server.calls('config/read').length, 0)
  })
})

test('逐字输出：按条目分段追加，结束时不重复整段；用量与上下文按累计上报', async () => {
  const usage = {
    total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 },
    last: { totalTokens: 70 },
    modelContextWindow: 1000,
  }

  await withServer(
    {
      'turn/start': [
        // 续接时会重放旧 turn 的用量；其他会话的内容也走同一条连接。
        {
          notify: [
            'thread/tokenUsage/updated',
            { turnId: 'old', tokenUsage: { total: { inputTokens: 9 } } },
          ],
        },
        { started: true },
        {
          notify: [
            'item/agentMessage/delta',
            { threadId: 'child', itemId: 'x', delta: '子代理' },
          ],
        },
        { delta: ['a', '你'] },
        { delta: ['a', '好'] },
        { answer: ['a', '你好'] },
        { notify: ['thread/tokenUsage/updated', { tokenUsage: usage }] },
        { delta: ['b', '完成'] },
        { answer: ['b', '完成'] },
        { end: 'completed' },
      ],
    },
    async (server, cwd) => {
      const events: CliEvent[] = []

      const result = await run(cwd, server, {
        onEvent: (event) => events.push(event),
      })

      assert.deepEqual(
        events.flatMap((event) =>
          event.type === 'assistant_preview' ? [[event.mode, event.text]] : [],
        ),
        [
          ['boundary', ''],
          ['append', '你'],
          ['append', '好'],
          ['boundary', ''],
          ['append', '完成'],
        ],
      )
      assert.equal(result.answer, '完成')
      assert.deepEqual(result.stats, {
        totalTokens: 120,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 60,
        contextUsedTokens: 70,
        contextWindowTokens: 1000,
      })
      assert.equal(events.filter((event) => event.type === 'stats').length, 1)
      assert.equal(events.filter((event) => event.type === 'session').length, 1)
      assert.ok(
        events.some(
          (event) => event.type === 'context' && event.usedTokens === 70,
        ),
      )
    },
  )
})

test('工具事件沿用 exec 的翻译；被拒绝的命令按失败显示', async () => {
  const command = (status: string, exitCode: number | null) => ({
    item: {
      type: 'commandExecution',
      id: 'cmd',
      command: 'ls',
      status,
      exitCode,
    },
  })

  await withServer(
    {
      'turn/start': [
        { started: true },
        { notify: ['item/started', command('inProgress', null)] },
        { notify: ['item/completed', command('declined', null)] },
        { answer: ['a', '好'] },
        { end: 'completed' },
      ],
    },
    async (server, cwd) => {
      const events: CliEvent[] = []
      await run(cwd, server, { onEvent: (event) => events.push(event) })
      const end = events.find((event) => event.type === 'tool_end')
      assert.ok(events.some((event) => event.type === 'tool_start'))
      assert.equal(end?.type === 'tool_end' && end.failed, true)
    },
  )
})

test('人工请求：工具完成即结束进程，不发中断；之后用新进程续接同一会话', async () => {
  await withDirectory(async (cwd) => {
    const paused = fakeAppServer(cwd, {
      'turn/start': [
        { started: true },
        { notify: ['item/started', toolItem('inProgress')] },
        { notify: ['item/completed', toolItem('completed')] },
        { wait: 200 },
        { answer: ['late', '不应继续'] },
      ],
    })

    let pid = 0

    const request = await run(cwd, paused, {
      onProcessStart: (value) => (pid = value),
    })

    assert.deepEqual(request.toolCalls, [
      {
        toolUseId: 'request',
        toolName: 'request_approval',
        input: approvalInput,
      },
    ])
    assert.equal(request.answer, '')
    assert.equal(request.sessionId, 'thread-1')
    assert.equal(paused.calls('turn/interrupt').length, 0)
    gone(pid)

    const resumed = fakeAppServer(cwd, answering('已按批准执行'))

    const result = await run(cwd, resumed, {
      prompt: '已批准',
      sessionId: request.sessionId!,
    })

    assert.equal(result.answer, '已按批准执行')
    assert.equal(resumed.starts().length, 2)
    assert.equal(
      resumed.calls('thread/resume')[0]!.params!.threadId,
      'thread-1',
    )
  })
})

test('开始之前的失败都改用 exec，并记录原因', async () => {
  const cases: [string, ServerScript][] = [
    [
      'unsupported_version',
      { initialize: [{ reply: { userAgent: 'agent_team/0.171.9 (x)' } }] },
    ],
    ['open_rejected', { initialize: [{ refuse: 'unknown' }] }],
    ['open_unanswered', { initialize: [{ exit: 0 }] }],
    ['open_unanswered', { 'thread/start': [{ exit: 3 }] }],
    ['protocol_mismatch', { 'thread/start': [{ reply: {} }] }],
    ['turn_rejected', { 'turn/start': [{ refuse: 'bad input' }] }],
  ]

  await Promise.all(
    cases.map(([reason, script]) =>
      withServer(script, async (server, cwd) => {
        const events: CliEvent[] = []
        const states: unknown[] = []

        const result = await run(cwd, server, {
          onEvent: (event) => events.push(event),
          onLiveInput: (state) => states.push(state),
        })

        assert.equal(result.answer, '由 exec 完成')
        assert.deepEqual(
          events.filter((event) => event.type === 'fallback'),
          [{ type: 'fallback', reason }],
        )
        assert.equal(states.at(-1), 'unsupported')
        gone(server.starts()[0]!.started!)
      }),
    ),
  )
})

test('续接失败改用 exec 时仍续接原会话', async () => {
  await withServer(
    { 'thread/resume': [{ refuse: 'no rollout found' }] },
    async (server, cwd) => {
      await run(cwd, server, { sessionId: 'old' })
      assert.deepEqual(server.resumed, ['old'])
    },
  )
})

test('开始之后或无法判断是否开始的失败不改用 exec，避免执行两次', async () => {
  const cases: ServerScript[] = [
    { 'turn/start': [{ exit: 0 }] },
    { 'turn/start': [{ started: true }, { exit: 0 }] },
    // 已有回复但没有正常结束，也不能当作完成。
    { 'turn/start': [{ started: true }, { answer: ['a', '半'] }, { exit: 0 }] },
  ]

  await Promise.all(
    cases.map((script) =>
      withServer(script, async (server, cwd) => {
        await assert.rejects(run(cwd, server), ProviderCliError)
        assert.equal(server.execUsed(), false)
        assert.equal(server.starts().length, 1)
      }),
    ),
  )
})

test('终止没有得到确认时报告状态未知，不改用 exec', async () => {
  await withServer(
    { 'thread/start': [{ refuse: 'broken' }] },
    async (server, cwd) => {
      await assert.rejects(
        run(cwd, server, {
          stopProcess: async (child) => {
            child.kill()
            return false
          },
        }),
        /^Error: STATE_UNCERTAIN$/,
      )
      assert.equal(server.execUsed(), false)
    },
  )
})

test('供应商错误沿用原有分类；Codex 自己会重试的断线不算失败', async () => {
  await withServer(
    {
      'turn/start': [
        { started: true },
        {
          fail: {
            message: 'You have hit your usage limit',
            codexErrorInfo: 'usageLimitExceeded',
          },
        },
      ],
    },
    async (server, cwd) => {
      await assert.rejects(
        run(cwd, server),
        (error: unknown) =>
          error instanceof ProviderCliError &&
          error.failure.type === 'quota_exhausted' &&
          error.sessionId === 'thread-1',
      )
      assert.equal(server.execUsed(), false)
    },
  )
  await withServer(
    {
      'turn/start': [
        { started: true },
        {
          notify: [
            'error',
            {
              error: {
                message: 'Reconnecting... 1/5',
                codexErrorInfo: {
                  responseStreamDisconnected: { httpStatusCode: 401 },
                },
              },
              willRetry: true,
            },
          ],
        },
        { stderr: 'ERROR 401 Unauthorized' },
        { answer: ['a', '恢复'] },
        { end: 'completed' },
      ],
    },
    async (server, cwd) =>
      assert.equal((await run(cwd, server)).answer, '恢复'),
  )
})

test('收到审批类请求时不同意，也不让 turn 一直等待', async () => {
  await withServer(
    {
      'turn/start': [
        { started: true },
        {
          raw: {
            id: 'ask-1',
            method: 'item/commandExecution/requestApproval',
            params: {},
          },
        },
        { raw: { id: 'ask-2', method: 'item/tool/call', params: {} } },
        { answer: ['a', '好'] },
        { end: 'completed' },
      ],
    },
    async (server, cwd) => {
      await run(cwd, server)
      const replies = server.received().filter((entry) => !entry.method)
      assert.deepEqual(
        replies.find((entry) => String(entry.id) === 'ask-1')?.result,
        { decision: 'decline' },
      )
      assert.ok(replies.find((entry) => String(entry.id) === 'ask-2')?.error)
    },
  )
})

test('飞书服务的角色用命令行挂上应用层工具；app-server 不接受 --profile', () => {
  const args = new CodexAdapter().interactivePlan()!.args
  assert.deepEqual(args.slice(-2), ['app-server', '--stdio'])
  assert.equal(args[0], '-c')
  assert.match(
    args[1]!,
    /^mcp_servers\.agent_team=\{command=".+",args=\[.+\],env_vars=\[.*AGENT_TEAM_CHAT_ID.*\]\}$/,
  )
  assert.equal(args.length, 4)
})

test('只有打开开关的可写角色使用 app-server', async () => {
  assert.equal(
    new CodexAdapter({ permission: 'read-only' }).interactivePlan(),
    undefined,
  )
  assert.deepEqual(
    new CodexAdapter({ permission: 'workspace-write' })
      .interactivePlan()
      ?.args.slice(-2),
    ['app-server', '--stdio'],
  )
  await withDirectory(async (cwd) => {
    const server = fakeAppServer(cwd)

    const result = await createCliExecution()({
      adapter: server.adapter,
      cwd,
      prompt: '默认关闭',
    })

    assert.equal(result.answer, '由 exec 完成')
    assert.equal(server.starts().length, 0)
  })
  assert.deepEqual(parseStartOptions(['/data', '--interactive=codex']), {
    dataDirectory: '/data',
    silent: false,
    interactiveClis: ['codex'],
  })
  for (const flag of ['claude', '', 'codex,claude', 'codex,codex'])
    assert.throws(() => parseStartOptions(['/data', `--interactive=${flag}`]))
})

test('版本判断：低于已核实版本或无法解析时不使用', () => {
  for (const agent of ['a/0.172.0 (x)', 'a/0.172.1', 'a/0.180.0', 'a/1.0.0'])
    assert.equal(isSupportedCodex(agent), true, agent)
  for (const agent of ['a/0.171.9', 'a/0.99.0', 'codex', undefined])
    assert.equal(isSupportedCodex(agent), false, String(agent))
})
