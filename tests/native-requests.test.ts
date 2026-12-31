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
    const snapshot = await fixture.snapshot()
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
