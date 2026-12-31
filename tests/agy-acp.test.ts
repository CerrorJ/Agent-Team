import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgyAdapter } from '../src/cli/agy-adapter.js'
import { agyHistoryPage } from '../src/cli/agy-history.js'
import { executeWithLiveInput } from '../src/cli/interactive-execution.js'
import type { SendOutcome } from '../src/cli/interactive.js'
import { getCliAdapter, parseCliId } from '../src/cli/registry.js'
import type { RunCliOptions } from '../src/cli/runner.js'
import type { CliAdapter, CliEvent } from '../src/cli/types.js'
import { parseCliRequest } from '../src/core/command-parser.js'
import { cliCheckResult } from '../src/kernel/cli-check-result.js'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { withDirectory } from './helpers/fake-codex.js'
import type { Received } from './helpers/fake-app-server.js'

const script = fileURLToPath(
  new URL('./helpers/agy-process.mjs', import.meta.url),
)

const fake = (
  cwd: string,
  scene: string,
  source: CliAdapter = new AgyAdapter(),
) => {
  const log = join(cwd, 'acp.log')
  const plan = source.interactivePlan!()!

  const adapter: CliAdapter = {
    id: source.id,
    displayName: source.displayName,
    command: process.execPath,
    stopToolConfirmation: 'completed',
    buildArgs: () => assert.fail('不得使用一次性执行'),
    buildResumeArgs: () => assert.fail('不得改道续接'),
    buildCompactPlan: () => assert.fail(),
    parseEvents: () => assert.fail(),
    interactivePlan: () => ({ ...plan, args: [script, scene, log] }),
  }

  const calls = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Received)

  const run = (options: Partial<RunCliOptions> = {}) =>
    executeWithLiveInput({
      adapter,
      cwd,
      prompt: '开始',
      env: {
        AGENT_TEAM_CHAT_ID: '',
        AGENT_TEAM_OWNER_OPEN_ID: '',
        SCHEDULE_API_PORT: '',
        SCHEDULE_API_TOKEN: '',
        AGY_MODEL: '',
        AGY_THOUGHT_LEVEL: '',
      },
      timeoutMs: 10000,
      ...options,
    })

  return { adapter, calls, run }
}

test('agy 入口、版本与历史会话严格按项目选择', () => {
  assert.equal(parseCliId('agy'), 'agy')
  assert.deepEqual(parseCliRequest('@助手 /agy 写测试'), {
    cliId: 'agy',
    prompt: '写测试',
  })
  assert.equal(getCliAdapter('agy').interactivePlan?.()?.args[0], 'acp')
  assert.equal(
    cliCheckResult(
      { cli: 'agy', check: 'version' },
      { exitCode: 0, output: '1.5.18\n', confirmedEnded: true },
    ).version,
    '1.5.18',
  )

  const entry = {
    sessionId: randomUUID(),
    title: '任务',
    updatedAt: new Date().toISOString(),
    cwd: process.cwd(),
  }

  const sessions = [
    entry,
    { ...entry, cwd: join(entry.cwd, 'elsewhere') },
    { ...entry, sessionId: 'bad' },
  ]

  assert.deepEqual(agyHistoryPage({ sessions }, entry.cwd), [
    { id: entry.sessionId, title: entry.title, updatedAt: entry.updatedAt },
  ])
})

test('飞书 ACP 只向宿主工具显式传入任务上下文，拒绝额外授权', () =>
  withDirectory(async (cwd) => {
    const f = fake(cwd, 'normal')

    const env = {
      AGENT_TEAM_CHAT_ID: 'chat',
      AGENT_TEAM_OWNER_OPEN_ID: 'owner',
      SCHEDULE_API_PORT: '12000',
      SCHEDULE_API_TOKEN: 'test',
      AGY_MODEL: 'example',
      AGY_THOUGHT_LEVEL: 'low',
      OTHER: 'private',
    }

    const result = await f.run({ env })
    assert.equal(result.answer, '第二段')
    const calls = f.calls()
    const opened = calls.find((c) => c.method === 'session/new')!.params!
    assert.equal(opened.cwd, cwd)

    const [server] = opened.mcpServers as [
      { name: string; env: { name: string; value: string }[] },
    ]

    assert.equal(server.name, 'agent_team')
    assert.deepEqual(
      server.env.map(({ value }) => value),
      ['chat', 'owner', '12000', 'test'],
    )
    assert.deepEqual(
      calls
        .filter((c) => c.method === 'session/set_config_option')
        .map((c) => c.params?.value),
      ['example', 'low'],
    )
    assert.deepEqual(calls.find((c) => c.id === 99)?.result, {
      outcome: { outcome: 'cancelled' },
    })
  }))

test('跨进程续接不回放旧内容，先收到 end_turn 也要等插话和全部输出', () =>
  withDirectory(async (cwd) => {
    const f = fake(cwd, 'steer')
    const events: CliEvent[] = []
    let outcome: Promise<SendOutcome> | undefined

    const result = await f.run({
      sessionId: 'saved',
      onEvent: (e) => events.push(e),
      onLiveInput: (state) => {
        if (typeof state === 'object')
          outcome = state.send({ id: '1', text: '补充' })
      },
    })

    assert.equal(await outcome, 'delivered')
    assert.equal(result.answer, '第一段第二段')
    assert.equal(result.sessionId, 'saved')
    assert.equal(result.stats?.totalTokens, 38)
    assert.equal(result.stats?.contextWindowTokens, 200)
    assert.equal(events.filter((e) => e.type === 'assistant_preview').length, 2)

    const prompts = f
      .calls()
      .filter((c) => c.method === 'session/prompt')
      .map((c) => c.params?.prompt)

    assert.equal(prompts.length, 2)
    assert.match(
      JSON.stringify(prompts[0]),
      /开始.*mcp_agent_team_schedule_manage/,
    )
    assert.deepEqual(prompts[1], [{ type: 'text', text: '补充' }])
  }))

for (const scene of ['reject', 'disconnect'])
  test('插话失败有明确结论 ' + scene, () =>
    withDirectory(async (cwd) => {
      const f = fake(cwd, scene)
      let outcome: Promise<SendOutcome> | undefined

      const work = f.run({
        onLiveInput: (state) => {
          if (typeof state === 'object')
            outcome = state.send({ id: '1', text: '补充' })
        },
      })

      if (scene === 'reject') assert.equal((await work).answer, '第一段第二段')
      else await assert.rejects(work)
      assert.equal(await outcome, scene === 'reject' ? 'rejected' : 'unknown')
      assert.equal(
        f.calls().filter((c) => c.method === 'session/prompt').length,
        2,
      )
    }),
  )

test('ACP 先发 cancel 通知，整树终止没有确认时仍为未知', () =>
  withDirectory(async (cwd) => {
    const f = fake(cwd, 'cancel')
    const controller = new AbortController()
    await assert.rejects(
      f.run({
        signal: controller.signal,
        onLiveInput: (state) => {
          if (typeof state === 'object') controller.abort()
        },
        stopProcess: async (child) => {
          child.kill()
          return false
        },
      }),
      /STATE_UNCERTAIN/,
    )
    const cancel = f.calls().find((c) => c.method === 'session/cancel')!
    assert.deepEqual(cancel.params, { sessionId: 'current' })
    assert.equal(cancel.id, undefined)
  }))

test('人工工具成功后结束进程，剔除 agy 专属参数', () =>
  withDirectory(async (cwd) => {
    const result = await fake(cwd, 'tool').run({
      stopToolNames: ['request_plan_review'],
    })

    assert.deepEqual(result.toolCalls?.[0]?.input, {
      title: '标题',
      summary: '摘要',
    })
    assert.equal(result.sessionId, 'current')
  }))

test('失败回执与其他服务器同名工具均不交给所有者', () =>
  withDirectory(async (cwd) => {
    const result = await fake(cwd, 'failed-tool').run({
      stopToolNames: ['request_plan_review'],
    })

    assert.equal(result.toolCalls, undefined)
    assert.equal(result.rejectedToolCalls?.length, 1)
    assert.equal(result.answer, '第二段')
  }))

test('旧版握手失败和输出被截断都不切换引擎或发布半成品', () =>
  withDirectory(async (cwd) => {
    const old = fake(cwd, 'old')
    await assert.rejects(old.run(), /1.5.18/)
    assert.equal(old.calls().length, 1)
    await assert.rejects(fake(cwd, 'limit').run(), /max_tokens/)
  }))

test('桌面可写角色使用 ACP，插话重复提交只写一次，角色和任务都拦截只读配置', async () => {
  await withDirectory(async (cwd) => {
    const f = await localKernelFixture((options) => {
      assert.equal(options.adapter.id, 'agy')
      return executeWithLiveInput({
        ...options,
        adapter: fake(cwd, 'steer', options.adapter).adapter,
      })
    })

    try {
      const role = {
        type: 'role.save',
        expectedVersion: 0,
        name: '测试',
        responsibility: '执行',
        cli: 'agy',
        model: '',
        permission: 'read-only',
      } as const

      await assert.rejects(f.command(role), /CAPABILITY_UNSUPPORTED/)
      const readOnly = await f.command({ ...role, cli: 'claude' })

      const request = {
        type: 'task.create',
        projectId: f.projectId,
        title: '任务',
        goal: '测试',
        acceptanceCriteria: '通过',
        engine: { cli: 'agy' },
      } as const

      await assert.rejects(
        f.command({ ...request, roleId: readOnly }),
        /CAPABILITY_UNSUPPORTED/,
      )

      const roleId = await f.command({
        ...role,
        name: '写入',
        permission: 'workspace-write',
      })

      const taskId = await f.command({ ...request, roleId })

      const runId = await f.command({
        type: 'run.start',
        taskId,
        expectedVersion: 1,
      })

      const steer = {
        type: 'run.steer',
        runId,
        message: { id: randomUUID(), text: '继续' },
      } as const

      await f.command(steer)
      await f.command(steer)
      const run = await waitForRun(f.kernel, runId)
      assert.equal(run.status, 'succeeded')
      assert.deepEqual(
        (await f.snapshot()).tasks[0]?.supplements?.map(
          (s) => s.delivery?.state,
        ),
        ['delivered'],
      )
      const calls = fake(cwd, 'steer').calls()
      assert.equal(calls.filter((c) => c.method === 'session/prompt').length, 2)
      assert.match(
        JSON.stringify(calls.find((c) => c.method === 'session/new')),
        /human-mcp-entry/,
      )
    } finally {
      await f.cleanup()
    }
  })
})

test('刚启动就退出，未收到本会话进度前不抢发补充', () =>
  withDirectory(async (cwd) => {
    const f = fake(cwd, 'early-exit')
    let outcome: Promise<SendOutcome> | undefined
    await assert.rejects(
      f.run({
        onLiveInput: (state) => {
          if (typeof state === 'object')
            outcome = state.send({ id: '1', text: '补充' })
        },
      }),
    )
    assert.equal(await outcome, 'rejected')
    assert.equal(
      f.calls().filter((c) => c.method === 'session/prompt').length,
      1,
    )
  }))
