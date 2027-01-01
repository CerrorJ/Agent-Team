import { writeFile, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { appToolFixture, answers } from './helpers/app-tool-fixture.js'
import { querySchedule } from '../src/kernel/schedule-query-client.js'
import { activitySchema, runPreviewSchema } from '../src/kernel/protocol.js'
import {
  codexObservation,
  agyObservation,
  claudeObservation,
} from '../src/cli/observations.js'
import type { Observation } from '../src/cli/interactive.js'
import { AgyEvents } from '../src/cli/agy-events.js'
import type { TrustedAppTools } from '../src/cli/trusted-app-tools.js'

test('三种协议只提取主会话展示字段，限制计划和子任务正文', () => {
  const seen: Observation[] = []
  const emit = (o: Observation) => seen.push(o)
  codexObservation(emit, 'turn/plan/updated', {
    plan: Array(90).fill({
      step: 'check',
      status: 'pending',
      private: 'hidden',
    }),
  })
  codexObservation(emit, 'turn/diff/updated', { diff: 'diff --git' })
  agyObservation(emit, {
    sessionUpdate: 'plan',
    entries: [{ content: 'inspect' }],
  })
  agyObservation(emit, {
    sessionUpdate: 'tool_call',
    content: [{ type: 'diff', oldText: 'before', newText: 'after' }],
  })
  claudeObservation(emit, {
    type: 'assistant',
    parent_tool_use_id: 'child',
    message: {
      content: [
        {
          name: 'TodoWrite',
          type: 'tool_use',
          input: { todos: [{ content: 'hidden' }] },
        },
      ],
    },
  })
  claudeObservation(emit, {
    type: 'system',
    subtype: 'task_started',
    task_id: 'test',
    prompt: 'hidden',
  })
  assert.equal(seen[0]?.kind === 'plan' && seen[0].items.length, 24)
  assert.deepEqual(
    seen.map((v) => v.kind),
    ['plan', 'diff', 'plan', 'diff', 'worker'],
  )
  assert.doesNotMatch(JSON.stringify(seen), /hidden/)
})

test('Claude 工具模式真实 MCP 在同一执行段查询，不能越权写入或在完成后访问', async () => {
  let endpoint = ''
  let observed = false

  const fixture = await appToolFixture([
    async (options) => {
      options.onProcessStart?.(process.pid)
      const adapter = options.adapter
      const args = adapter.buildArgs('', 'stdin')
      assert.equal(adapter.stopToolConfirmation, 'completed')
      assert.ok(!args.includes('--json-schema'))
      const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]!)

      const [name, server] = Object.entries(
        config.mcpServers as Record<string, TrustedAppTools>,
      )[0]!

      endpoint = server.env.WEFTPILOT_QUERY!
      assert.ok(endpoint)
      const client = new Client({ name: 'query-test', version: '1' })
      try {
        await client.connect(
          new StdioClientTransport({ ...server, stderr: 'pipe' }),
        )

        const list = await client.callTool({
          name: 'schedule_query',
          arguments: { action: 'list' },
        })

        assert.match(JSON.stringify(list.content), /当前项目没有定时任务/)

        const logs = await client.callTool({
          name: 'schedule_query',
          arguments: { action: 'logs' },
        })

        assert.match(JSON.stringify(logs.content), /还没有运行记录/)

        const other = await client.callTool({
          name: 'schedule_query',
          arguments: { action: 'logs', id: randomUUID() },
        })

        assert.equal(other.isError, true)
        await assert.rejects(
          querySchedule(endpoint, { action: 'removeAll' } as never),
        )
        await assert.rejects(
          querySchedule(endpoint, {
            action: 'list',
            projectId: randomUUID(),
          } as never),
        )
        await assert.rejects(
          querySchedule('invalid ' + endpoint.split(' ')[1], {
            action: 'list',
          }),
        )

        const call = (serverName: string) =>
          adapter.parseEvents(
            JSON.stringify({
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    name: 'mcp__' + serverName + '__request_plan_review',
                    id: 'a',
                    input: {},
                  },
                ],
              },
            }),
          )

        assert.equal(
          call('agent_team').some((e) => e.type === 'tool_call'),
          false,
        )
        assert.ok(
          call(name).some(
            (e) =>
              e.type === 'tool_call' && e.toolName === 'request_plan_review',
          ),
        )
        assert.equal(
          adapter.parseEvents(
            JSON.stringify({
              type: 'result',
              result: '直接回答',
              structured_output: { outcome: { kind: 'approval' } },
            }),
          )[0]?.type,
          'result',
        )

        const result = (content: unknown, is_error = false) =>
          adapter.parseEvents(
            JSON.stringify({
              type: 'user',
              message: {
                content: [
                  { type: 'tool_result', tool_use_id: 'a', content, is_error },
                ],
              },
            }),
          )[0]

        assert.equal((result('普通文字') as { failed: boolean }).failed, true)

        const proof = await client.callTool({
          name: 'request_plan_review',
          arguments: { title: '计划', summary: '仅申请确认' },
        })

        call(name)
        assert.equal(
          (result(proof.content, true) as { failed: boolean }).failed,
          true,
        )
        call(name)
        assert.equal(
          (result(proof.content) as { failed: boolean }).failed,
          false,
        )
        observed = true
        return { answer: 'done' }
      } finally {
        await client.close()
      }
    },
  ])

  try {
    const roleId = await fixture.saveRole({ cli: 'claude' })

    const task = await fixture.openTask(roleId, {
      engine: { cli: 'claude', claudeTools: true },
    })

    const run = await fixture.settled(await fixture.start(task))
    assert.equal(run.status, 'succeeded')
    assert.ok(observed)

    const history = await fixture.kernel.dispatch({
      protocolVersion: 1,
      id: run.id,
      requestId: randomUUID(),
      method: 'workspace.activity',
    })

    assert.equal(history.status, 'completed')

    const duration = activitySchema
      .array()
      .parse(history.result)
      .find((e) => e.execution)?.execution?.toolLoadMs

    assert.ok(duration !== undefined && duration > 0)
    assert.equal(fixture.calls.length, 1)
    await assert.rejects(querySchedule(endpoint, { action: 'list' }))
    assert.equal((await fixture.snapshot()).schedules.length, 0)
  } finally {
    await fixture.cleanup()
  }
})

test('只读 Claude 不加载可写工具，默认仍走结构化协议', async () => {
  const fixture = await appToolFixture([answers('ok')])
  try {
    const roleId = await fixture.saveRole({
      cli: 'claude',
      permission: 'read-only',
    })

    const task = await fixture.openTask(roleId, {
      engine: { cli: 'claude', claudeTools: true },
    })

    await fixture.settled(await fixture.start(task))
    const args = fixture.calls[0]!.adapter.buildArgs('', 'stdin')
    assert.ok(args.includes('--json-schema'))
    assert.ok(args.includes('--strict-mcp-config'))
    assert.ok(args.includes('{"mcpServers":{}}'))
  } finally {
    await fixture.cleanup()
  }
})

test('仅实时预览可见差异与计划，历史只留本段执行条件和耗时', async () => {
  let release!: () => void

  const wait = new Promise<void>((r) => {
    release = r
  })

  let ready!: () => void

  const started = new Promise<void>((r) => {
    ready = r
  })

  const fixture = await appToolFixture([
    async (options) => {
      options.onProcessStart?.(process.pid)
      options.observe?.({ kind: 'handshake' })
      options.observe?.({ kind: 'plan', items: ['private plan'] })
      options.observe?.({ kind: 'diff', text: 'private diff'.repeat(5000) })
      options.onEvent?.({
        type: 'model',
        model: 'reported-model',
        source: 'reported',
      })
      options.onEvent?.({
        type: 'model',
        model: 'fallback',
        source: 'configured',
      })
      options.onEvent?.({
        type: 'assistant_preview',
        mode: 'append',
        text: 'test',
      })
      ready()
      await wait
      return { answer: 'done' }
    },
  ])

  try {
    const repository = join(fixture.directory, 'repository')
    await appendFile(
      join(repository, '.git', 'info', 'exclude'),
      '\nCLAUDE.md\n',
    )
    await writeFile(join(repository, 'CLAUDE.md'), 'private local instructions')

    const id = await fixture.start(
      await fixture.openTask(await fixture.saveRole()),
    )

    await started
    const request = { protocolVersion: 1, id, requestId: randomUUID() } as const

    const live = await fixture.kernel.dispatch({
      ...request,
      method: 'workspace.runPreview',
    })

    assert.equal(live.status, 'completed')
    const preview = runPreviewSchema.parse(live.result)!
    assert.deepEqual(preview.execution?.missingFiles, ['CLAUDE.md'])
    assert.equal(preview.execution?.model, 'reported-model')
    assert.equal(preview.diff?.length, 12000)
    assert.equal(preview.plan?.[0], 'private plan')
    release()
    await fixture.settled(id)

    const history = await fixture.kernel.dispatch({
      ...request,
      requestId: randomUUID(),
      method: 'workspace.activity',
    })

    assert.equal(history.status, 'completed')
    assert.doesNotMatch(
      JSON.stringify(history),
      /private plan|private diff|private local instructions/,
    )

    const summary = activitySchema
      .array()
      .parse(history.result)
      .find((e) => e.execution)?.execution

    assert.deepEqual(summary?.missingFiles, ['CLAUDE.md'])
    assert.equal(summary?.mode, 'app-server')
    assert.ok(
      summary?.totalMs !== undefined &&
        summary.firstTextMs !== undefined &&
        summary.handshakeMs !== undefined,
    )
  } finally {
    release()
    await fixture.cleanup()
  }
})

test('ACP 子任务按工具调用 ID 归并，匿名更新和乱序终态保持计数', () => {
  const events: Observation[] = []

  const stream = new AgyEvents(
    () => {},
    (event) => events.push(event),
  )

  const emit = (fields: Record<string, unknown>) =>
    stream.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'child',
      ...fields,
    })

  emit({ name: 'invoke_subagent', status: 'pending' })
  emit({ status: 'in_progress' })
  emit({ status: 'in_progress' })
  emit({ status: 'completed' })
  emit({ status: 'in_progress' })
  emit({ status: 'completed' })
  emit({ toolCallId: 'other', name: 'read_file', status: 'in_progress' })
  emit({ toolCallId: 'second', name: 'invoke_subagent', status: 'failed' })
  assert.deepEqual(events, [
    { kind: 'worker', id: 'child', state: 'running' },
    { kind: 'worker', id: 'child', state: 'ended' },
    { kind: 'worker', id: 'second', state: 'ended' },
  ])
})
