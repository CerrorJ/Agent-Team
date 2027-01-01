import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { NativePermissions } from '../src/cli/native-permissions.js'
import { executeWithLiveInput } from '../src/cli/interactive-execution.js'
import { CodexAdapter } from '../src/cli/codex-adapter.js'

test('原生请求与业务审批隔离，决定仅在提交后回送一次，过期点击和跨 Run 决定被拒绝', async () => {
  const decisions: boolean[] = []

  const fixture = await localKernelFixture(async (options) => {
    const approve = options.approve!

    const decide = async (tool: string) =>
      decisions.push(
        await approve({ tool, detail: 'private command' }, options.signal!),
      )

    const answers = await options.askQuestions!(
      [
        {
          header: '',
          question: 'private question',
          options: [{ label: 'choice', description: '' }],
          free: false,
          multiple: false,
        },
      ],
      options.signal!,
    )

    assert.deepEqual(answers, [['choice']])
    await Promise.all([decide('read'), decide('write')])
    return { answer: 'done' }
  })

  try {
    const roleId = await fixture.command({
      type: 'role.save',
      expectedVersion: 0,
      name: 'dev',
      responsibility: 'work',
      cli: 'codex',
      model: '',
      permission: 'workspace-write',
    })

    const taskId = await fixture.command({
      type: 'task.create',
      roleId,
      projectId: fixture.projectId,
      title: 'review',
      goal: 'test',
      acceptanceCriteria: 'works',
      engine: { cli: 'codex', nativeApproval: true },
    })

    const runId = await fixture.command({
      type: 'run.start',
      taskId,
      expectedVersion: 1,
    })

    for (
      let i = 0;
      i < 150 && !(await fixture.snapshot()).nativeRequests?.length;
      i++
    )
      await delay(15)
    const question = (await fixture.snapshot()).nativeRequests![0]!
    assert.equal(question.questions?.length, 1)

    const cmd = {
      type: 'run.native.resolve',
      runId,
      requestId: question.id,
    } as const

    await assert.rejects(
      fixture.command({ ...cmd, decision: 'allow-once' }),
      /VALIDATION_FAILED/,
    )
    await assert.rejects(
      fixture.command({ ...cmd, decision: 'answer', answers: [['wrong']] }),
      /VALIDATION_FAILED/,
    )
    await fixture.command({ ...cmd, decision: 'answer', answers: [['choice']] })
    await assert.rejects(
      fixture.command({ ...cmd, decision: 'skip' }),
      /STALE_RUN/,
    )
    for (
      let i = 0;
      i < 100 && (await fixture.snapshot()).nativeRequests?.length !== 2;
      i++
    )
      await delay(10)
    const snapshot = await fixture.snapshot()
    assert.doesNotMatch(JSON.stringify(snapshot), /private question/)
    assert.equal(snapshot.runs[0]?.status, 'running')
    assert.equal(snapshot.humanRequests.length, 0)
    assert.equal(snapshot.nativeRequests?.length, 2)
    const [a, b] = snapshot.nativeRequests!
    const key = randomUUID()

    const request = {
      type: 'run.native.resolve',
      runId,
      requestId: a!.id,
      decision: 'allow-once',
    } as const

    await assert.rejects(
      fixture.command({ ...request, runId: randomUUID() }),
      /STALE_RUN/,
    )
    await assert.rejects(
      fixture.command({ ...request, decision: 'answer', answers: [['yes']] }),
      /VALIDATION_FAILED/,
    )
    await fixture.command(request, key)
    await fixture.command(request, key)
    await assert.rejects(
      fixture.command({ ...request, decision: 'deny' }, key),
      /IDEMPOTENCY_CONFLICT/,
    )
    await assert.rejects(fixture.command(request), /STALE_RUN/)
    await fixture.command({ ...request, decision: 'deny', requestId: b!.id })
    assert.equal((await waitForRun(fixture.kernel, runId)).status, 'succeeded')
    assert.deepEqual(decisions, [true, false])
    assert.ok(
      !JSON.stringify(await fixture.snapshot()).includes('private command'),
    )
  } finally {
    await fixture.cleanup()
  }
})

test('单次许可不会扩大为永久许可，重复 ID、撤销和断连拒绝', async () => {
  const c = new AbortController()

  const port = new NativePermissions({
    write: () => {},
    emit: () => {},
    finished: () => {},
    drain: () => {},
    signal: c.signal,
    approve: async () => true,
  })

  const params = { command: 'git status', cwd: '/sample' }
  assert.deepEqual(await port.codex(1, params), { decision: 'accept' })
  assert.deepEqual(await port.codex(1, params), { decision: 'decline' })

  const options = [
    { kind: 'allow_always', optionId: 'always' },
    { kind: 'allow_once', optionId: 'one' },
  ]

  const agy = { options, toolCall: { rawInput: { command: 'git status' } } }
  assert.deepEqual(await port.agy(2, agy), {
    outcome: { outcome: 'selected', optionId: 'one' },
  })
  assert.deepEqual(
    await port.agy(3, { ...agy, options: options.slice(0, 1) }),
    { outcome: { outcome: 'cancelled' } },
  )
  const cancelled = port.codex(4, params)
  port.cancel(4)
  assert.deepEqual(await cancelled, { decision: 'decline' })
  c.abort()
  assert.equal(
    (await port.claude('5', { tool_name: 'Bash', input: params })).response
      .response.behavior,
    'deny',
  )
})

test('需要原生权限确认时不允许退回一次性执行', async () => {
  const adapter = new CodexAdapter({ permission: 'read-only' })
  await assert.rejects(
    executeWithLiveInput({
      adapter,
      approve: async () => true,
      prompt: 'test',
      cwd: process.cwd(),
    }),
    /CAPABILITY_UNSUPPORTED/,
  )
})

test('提问不能触发授权，密文、重复问题和撤回的请求均不回填', async () => {
  let calls = 0

  const port = new NativePermissions({
    write: () => {},
    emit: () => {},
    finished: () => {},
    drain: () => {},
    signal: new AbortController().signal,
    approve: async () => {
      throw new Error('not a permission')
    },
    askQuestions: async (questions) => {
      calls++
      return questions.map((q) => (q.multiple ? ['a', 'b'] : ['a']))
    },
  })

  const q = {
    id: 'area',
    question: 'where?',
    options: [{ label: 'a' }, { label: 'b' }],
  }

  assert.deepEqual(await port.codexInput(1, { questions: [q] }), {
    answers: { area: { answers: ['a'] } },
  })
  assert.deepEqual(
    await port.codexInput(2, { questions: [{ ...q, isSecret: true }] }),
    { answers: {} },
  )
  assert.deepEqual(await port.codexInput(3, { questions: [q, q] }), {
    answers: {},
  })
  const pending = port.codexInput(4, { questions: [q] })
  port.cancel(4)
  assert.deepEqual(await pending, { answers: {} })
  const questions = [{ ...q, multiSelect: true }]

  const result = await port.claude('5', {
    tool_name: 'AskUserQuestion',
    input: { questions, answers: {}, command: 'unsafe' },
  })

  assert.deepEqual(result.response.response, {
    behavior: 'allow',
    updatedInput: { questions, answers: { 'where?': 'a, b' } },
  })
  assert.equal(calls, 3)
})

test('Claude 无参数 MCP 可明确许可，空命令仍拒绝且不能重复授权', async () => {
  const calls: unknown[] = []

  const port = new NativePermissions(
    {
      signal: new AbortController().signal,
      write: () => {},
      emit: () => {},
      finished: () => {},
      drain: () => {},
      approve: async (operation) => {
        calls.push(operation)
        return true
      },
    },
    'agent_team_fixed',
  )

  const decision = async (id: string, tool_name: string, input: unknown) =>
    (await port.claude(id, { tool_name, input })).response.response

  assert.deepEqual(await decision('1', 'mcp__external__proof', {}), {
    behavior: 'allow',
    updatedInput: {},
  })
  assert.equal(
    (await decision('1', 'mcp__external__proof', {})).behavior,
    'deny',
  )
  assert.equal((await decision('2', 'Bash', {})).behavior, 'deny')
  assert.equal(
    (await decision('3', 'mcp__external__proof', [])).behavior,
    'deny',
  )
  assert.equal(
    (
      await decision('4', 'mcp__agent_team_fixed__schedule_query', {
        action: 'list',
      })
    ).behavior,
    'allow',
  )
  assert.equal(
    (
      await decision('5', 'mcp__agent_team_other__schedule_query', {
        action: 'list',
      })
    ).behavior,
    'allow',
  )
  assert.equal(
    (
      await decision('6', 'mcp__agent_team_fixed__request_plan_review', {
        title: 'Review',
      })
    ).behavior,
    'allow',
  )
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[0], { tool: 'mcp__external__proof', detail: '{}' })
  assert.equal((calls[1] as { purpose: string }).purpose, 'host-query')
  assert.equal((calls[2] as { purpose?: string }).purpose, undefined)
  assert.equal((calls[3] as { purpose: string }).purpose, 'host-request')
})
