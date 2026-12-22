import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClaudeAdapter } from '../src/cli/claude-adapter.js'
import { CodexAdapter } from '../src/cli/codex-adapter.js'
import { terminateCli } from '../src/cli/process-stop.js'
import {
  ProviderCliError,
  runCli,
  type RunCliOptions,
} from '../src/cli/runner.js'
import type { CliAdapter } from '../src/cli/types.js'
import {
  approvalInput,
  completed,
  fakeCodex,
  invalid,
  message,
  refused,
  started,
  thread,
  withDirectory,
  type Step,
} from './helpers/fake-codex.js'

const run = (
  cwd: string,
  source: Step[] | CliAdapter,
  options: Partial<RunCliOptions> = {},
) =>
  runCli({
    adapter: Array.isArray(source) ? fakeCodex(source) : source,
    cwd,
    prompt: 'test',
    // 独立端点，避免供应商错误用例的冷却状态影响其他用例
    env: { OPENAI_BASE_URL: `https://fixture.invalid/${cwd}` },
    stopToolNames: ['request_approval'],
    ...options,
  })

const incomplete = /^Error: HUMAN_REQUEST_INCOMPLETE$/

for (const exit of [0, 3])
  test(`工具开始后进程以 ${exit} 退出：报告请求未完成，不沿用半成品`, async () => {
    await withDirectory(async (cwd) => {
      await assert.rejects(
        run(cwd, [
          { emit: thread },
          { emit: started('a') },
          { emit: message('后续回答不能掩盖未完成的请求') },
          { exit },
        ]),
        incomplete,
      )
    })
  })

test('工具开始后一直没有回执：到达上限即终止，不让未批准的片段继续存活', async () => {
  await withDirectory(async (cwd) => {
    let pid = 0
    await assert.rejects(
      run(
        cwd,
        [
          { emit: thread },
          { emit: started('a') },
          { wait: 8000 },
          { touch: 'continued' },
        ],
        { stopToolConfirmMs: 200, onProcessStart: (value) => (pid = value) },
      ),
      incomplete,
    )
    assert.throws(() => process.kill(pid, 0), /ESRCH/)
    assert.equal(existsSync(join(cwd, 'continued')), false)
  })
})

test('参数被拒后片段继续，纠正成功才停止；两次调用分别归入拒绝与接受', async () => {
  await withDirectory(async (cwd) => {
    const partial = { operation: '缺少其他字段' }

    const result = await run(cwd, [
      { emit: thread },
      { emit: started('a', partial) },
      { emit: invalid('a', partial) },
      { wait: 300 },
      { touch: 'corrected' },
      { emit: started('b') },
      { emit: completed('b') },
      { wait: 8000 },
      { touch: 'continued' },
    ])

    assert.equal(existsSync(join(cwd, 'corrected')), true)
    assert.equal(existsSync(join(cwd, 'continued')), false)
    assert.equal(result.sessionId, 'fake-thread')
    assert.deepEqual(result.toolCalls, [
      { toolUseId: 'b', toolName: 'request_approval', input: approvalInput },
    ])
    assert.deepEqual(result.rejectedToolCalls, [
      { toolUseId: 'a', toolName: 'request_approval', input: partial },
    ])
  })
})

test('参数格式错误且模型未纠正：只作为被拒调用返回，不出现在已接受调用里', async () => {
  await withDirectory(async (cwd) => {
    const result = await run(cwd, [
      { emit: thread },
      { emit: started('a', { questions: 1 }) },
      { emit: invalid('a', { questions: 1 }) },
      { emit: message('放弃请求') },
      { exit: 0 },
    ])

    assert.equal(result.answer, '放弃请求')
    assert.equal(result.toolCalls, undefined)
    assert.equal(result.rejectedToolCalls?.[0]?.toolUseId, 'a')
  })
})

test('参数不是合法 JSON 时 Codex 不发工具事件：不误停，纠正后正常停止', async () => {
  await withDirectory(async (cwd) => {
    const result = await run(cwd, [
      { emit: thread },
      { stderr: 'failed to parse tool call arguments: EOF while parsing' },
      { emit: started('a') },
      { emit: completed('a') },
    ])

    assert.equal(result.toolCalls?.[0]?.toolUseId, 'a')
    assert.equal(result.rejectedToolCalls, undefined)
  })
})

test('被审批策略拒绝的调用不算完成，不会发布给所有者', async () => {
  await withDirectory(async (cwd) => {
    const result = await run(cwd, [
      { emit: thread },
      { emit: started('a') },
      { emit: refused('a') },
      { emit: message('无法提交') },
      { exit: 0 },
    ])

    assert.equal(result.toolCalls, undefined)
    assert.equal(result.rejectedToolCalls?.length, 1)
  })
})

test('正常完成：回执到达才请求终止，且只终止一次；采用回执里的最终参数', async () => {
  await withDirectory(async (cwd) => {
    const order: string[] = []

    const result = await run(
      cwd,
      [
        { emit: thread },
        { emit: started('a', {}) },
        { wait: 300 },
        { emit: completed('a') },
        { wait: 8000 },
        { touch: 'continued' },
      ],
      {
        onEvent: (event) => order.push(event.type),
        stopProcess: (child) => {
          order.push('stop')
          return terminateCli(child)
        },
      },
    )

    assert.deepEqual(order.slice(-4), [
      'tool_start',
      'tool_call',
      'tool_end',
      'stop',
    ])
    assert.deepEqual(result.toolCalls?.[0]?.input, approvalInput)
    assert.equal(existsSync(join(cwd, 'continued')), false)
  })
})

for (const wait of [0, 40, 120])
  test(`完成事件后 ${wait}ms 进程自行正常退出：与终止请求交错仍返回请求`, async () => {
    await withDirectory(async (cwd) => {
      const result = await run(cwd, [
        { emit: thread },
        { emit: started('a') },
        { emit: completed('a') },
        { wait },
        { exit: 0 },
      ])

      assert.deepEqual(result.toolCalls?.[0]?.input, approvalInput)
      assert.equal(result.sessionId, 'fake-thread')
    })
  })

test('请求已完成但终止无法确认：保留 STATE_UNCERTAIN，不提前发布', async () => {
  await withDirectory(async (cwd) => {
    await assert.rejects(
      run(
        cwd,
        [
          { emit: thread },
          { emit: started('a') },
          { emit: completed('a') },
          { exit: 0 },
        ],
        { stopProcess: async () => false },
      ),
      /^Error: STATE_UNCERTAIN$/,
    )
  })
})

test('请求未完成时供应商已给出明确错误：保留该原因供额度与故障处理', async () => {
  await withDirectory(async (cwd) => {
    await assert.rejects(
      run(cwd, [
        { emit: thread },
        { emit: started('a') },
        {
          emit: {
            type: 'turn.failed',
            error: { message: 'insufficient_quota' },
          },
        },
        { exit: 1 },
      ]),
      (error: unknown) =>
        error instanceof ProviderCliError &&
        error.failure.type === 'quota_exhausted',
    )
  })
})

test('独立飞书服务与 Claude 的停止时机不变：出现调用即终止，不等回执', async () => {
  assert.equal(new CodexAdapter().stopToolConfirmation, 'start')
  assert.equal(
    (new ClaudeAdapter() as CliAdapter).stopToolConfirmation,
    undefined,
  )
  await withDirectory(async (cwd) => {
    const result = await run(
      cwd,
      fakeCodex(
        [
          { emit: thread },
          { emit: started('a') },
          { wait: 8000 },
          { touch: 'continued' },
        ],
        new CodexAdapter(),
      ),
    )

    assert.deepEqual(result.toolCalls, [
      { toolUseId: 'a', toolName: 'request_approval', input: approvalInput },
    ])
    assert.equal(existsSync(join(cwd, 'continued')), false)
  })
})
