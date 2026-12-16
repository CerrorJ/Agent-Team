import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { WorkspaceStore } from '../src/kernel/workspace-store.js'
import { readClaudeUsage, recordLiveCli } from '../src/kernel/live-cli.js'
import {
  emptySteps,
  stepLimit,
  updateSteps,
} from '../src/kernel/live-cli-steps.js'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { ClaudeAdapter } from '../src/cli/claude-adapter.js'
import { CodexAdapter } from '../src/cli/codex-adapter.js'
import { cliCheckResult } from '../src/kernel/cli-check-result.js'
import { requestCodexUsage } from '../src/kernel/codex-usage-probe.js'
import type { EmbeddedKernel } from '../src/kernel/kernel.js'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { fulfillTrial } from './helpers/role-trial-fixture.js'
import { enableTestRole } from './helpers/team-fixture.js'

test('Claude 预览接受助手文字，忽略思考、工具参数和子代理', () => {
  const adapter = new ClaudeAdapter({
    permission: 'read-only',
    humanRequests: true,
  })

  const line = (delta: object, parent_tool_use_id: string | null = null) =>
    JSON.stringify({
      type: 'stream_event',
      parent_tool_use_id,
      event: { type: 'content_block_delta', delta },
    })

  const delta = { type: 'text_delta', text: '正在检查' }
  assert.deepEqual(adapter.parseEvents(line(delta)), [
    { type: 'assistant_preview', mode: 'append', text: '正在检查' },
  ])
  assert.deepEqual(adapter.parseEvents(line(delta, 'worker-id')), [])
  for (const type of ['thinking_delta', 'input_json_delta'])
    assert.deepEqual(adapter.parseEvents(line({ ...delta, type })), [])
  assert.deepEqual(new ClaudeAdapter().parseEvents(line(delta)), [])
})

test('Claude 额度只接收已返回的时间窗或百分比，不把缺省值当作零', () => {
  const adapter = new ClaudeAdapter({ permission: 'read-only' })

  const read = (rate_limit_info: object) =>
    adapter.parseEvents(
      JSON.stringify({ type: 'rate_limit_event', rate_limit_info }),
    )

  assert.deepEqual(read({ status: 'allowed', rateLimitType: 'five_hour' }), [])
  assert.deepEqual(
    read({
      unifiedWindows: {
        five_hour: { utilization: 0.25, resetsAt: 1_800_000_000 },
        seven_day: { utilization: 1.1 },
      },
    }),
    [
      {
        type: 'account_usage',
        windows: [{ minutes: 300, usedPercent: 25, resetsAt: 1_800_000_000 }],
      },
    ],
  )
})

test('Claude 额度合并同一执行的时间窗，隔离自定义模型和其他执行', () => {
  const database = new DatabaseSync(':memory:')
  try {
    const store = new WorkspaceStore(database)

    const send = (runId: string, minutes: number, defaultClaude = true) =>
      recordLiveCli({
        store,
        runId: 'same-run',
        segmentId: runId,
        defaultClaude,
        event: {
          type: 'account_usage',
          windows: [{ minutes, usedPercent: 25 }],
        },
      })

    send('first', 300)
    send('first', 10_080)
    send('custom', 300, false)
    assert.deepEqual(
      readClaudeUsage(store)?.windows.map((window) => window.minutes),
      [300, 10_080],
    )
    send('second', 10_080)
    assert.deepEqual(
      readClaudeUsage(store)?.windows.map((window) => window.minutes),
      [10_080],
    )
  } finally {
    database.close()
  }
})

test('Codex 已完成消息预览保留原有最终结果事件', () => {
  const adapter = new CodexAdapter({ permission: 'read-only' })

  const line = JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text: '已检查' },
  })

  assert.deepEqual(adapter.parseEvents(line), [
    { type: 'assistant_preview', mode: 'replace', text: '已检查' },
    { type: 'result', answer: '已检查' },
  ])
})

test('Codex 额度探针只握手和读额度，返回结果中不保留账户标识', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const messages: string[] = []
  stdin.setEncoding('utf8')
  stdin.on('data', (line: string) => messages.push(JSON.parse(line).method))
  requestCodexUsage({ stdin, stdout })
  stdout.write('{"id":1,"result":{}}\n')
  stdout.write('{"id":1,"result":{}}\n')

  const result = {
    id: 2,
    result: {
      accountId: 'private-account',
      rateLimits: {
        primary: {
          usedPercent: 0,
          windowDurationMins: 300,
          resetsAt: 1_800_000_000,
        },
        secondary: { usedPercent: -1, windowDurationMins: 10_080 },
      },
    },
  }

  const output = JSON.stringify(result)
  const drained = once(stdin, 'end')
  stdout.end(output + '\n')
  await drained
  assert.deepEqual(messages, [
    'initialize',
    'initialized',
    'account/rateLimits/read',
  ])

  const check = cliCheckResult(
    { cli: 'codex', check: 'usage' },
    {
      output,
      exitCode: 0,
      confirmedEnded: true,
    },
  )

  assert.equal(check.code, 'CLI_USAGE_READ')
  assert.deepEqual(check.usage?.windows, [
    { minutes: 300, usedPercent: 0, resetsAt: 1_800_000_000 },
  ])
  assert.doesNotMatch(JSON.stringify(check), /private-account/)
})

const preview = async (kernel: EmbeddedKernel, id: string) => {
  const result = await kernel.dispatch({
    method: 'workspace.runPreview',
    protocolVersion: 1,
    requestId: randomUUID(),
    id,
  })

  assert.equal(result.status, 'completed')
  return result.result
}

const deferred = () => {
  let resolve: () => void = () => undefined

  const promise = new Promise<void>((done) => {
    resolve = done
  })

  return { promise, resolve }
}

test('运行中的预览仅在指定执行可读，审批正文不显示，终态仅有正式交付', async () => {
  const active = deferred()
  const finish = deferred()

  const fixture = await localKernelFixture(async (options) => {
    const trial = fulfillTrial(options)
    if (trial) return trial

    const send = (mode: 'append' | 'replace' | 'boundary', text: string) =>
      options.onEvent?.({ type: 'assistant_preview', mode, text })

    send('append', '临时')
    send('append', '回复')
    send('boundary', '')
    send('append', ' {')
    send('append', '"outcome":"隐藏的控制消息"}')
    active.resolve()
    await finish.promise
    return { answer: '正式结果' }
  })

  try {
    const roleId = await enableTestRole(fixture, '预览测试角色')

    const taskId = await fixture.command({
      type: 'task.create',
      projectId: fixture.projectId,
      roleId,
      title: '预览专用任务',
      goal: '执行',
      acceptanceCriteria: '返回正式交付',
    })

    const id = await fixture.command({
      type: 'run.start',
      taskId,
      expectedVersion: 1,
    })

    await active.promise
    assert.deepEqual(await preview(fixture.kernel, id), {
      text: '临时回复',
      truncated: false,
      steps: [],
      omittedSteps: 0,
    })
    assert.doesNotMatch(
      JSON.stringify(await fixture.snapshot()),
      /临时回复|隐藏的控制消息/,
    )
    finish.resolve()
    assert.equal((await waitForRun(fixture.kernel, id)).status, 'succeeded')
    assert.equal(await preview(fixture.kernel, id), null)
    assert.equal(
      (await fixture.snapshot()).deliveries.find((item) => item.runId === id)
        ?.answer,
      '正式结果',
    )
  } finally {
    finish.resolve()
    await fixture.cleanup()
  }
})

test('执行中的工具步骤只在内存中累积：结束状态、失败和数量上限', () => {
  let steps = emptySteps()

  const start = (id: string, detail?: string) =>
    updateSteps(steps, {
      type: 'tool_start',
      toolUseId: id,
      toolName: 'Bash',
      label: '运行命令',
      ...(detail ? { detail } : {}),
    })

  steps = start('a', 'pnpm test')
  steps = start('b')
  steps = updateSteps(steps, {
    type: 'tool_end',
    toolUseId: 'a',
    failed: false,
  })
  steps = updateSteps(steps, { type: 'tool_end', toolUseId: 'b', failed: true })
  assert.deepEqual(steps.steps, [
    { id: 'a', label: '运行命令', detail: 'pnpm test', state: 'done' },
    { id: 'b', label: '运行命令', state: 'failed' },
  ])
  assert.equal(updateSteps(steps, { type: 'context', usedTokens: 1 }), steps)
  for (let index = 0; index < stepLimit + 5; index++) steps = start(`s${index}`)
  assert.equal(steps.steps.length, stepLimit)
  assert.equal(steps.omitted, 7)
  assert.equal(steps.steps.at(-1)?.id, `s${stepLimit + 4}`)
})
