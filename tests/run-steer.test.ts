import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { RunCliOptions } from '../src/cli/runner.js'
import { executeWithLiveInput } from '../src/cli/interactive-execution.js'
import { recoverLiveInput } from '../src/kernel/live-input.js'
import { taskSchema } from '../src/kernel/business-contracts.js'
import { WorkspaceStore } from '../src/kernel/workspace-store.js'
import type { SupplementDeliveryState } from '../src/kernel/task-run-input-contracts.js'
import {
  answering,
  fakeAppServer,
  type ServerScript,
} from './helpers/fake-app-server.js'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import { until } from './helpers/scheduler-fixture.js'
import { workspaceFixture } from './helpers/run-fixture.js'

type Permission = 'read-only' | 'workspace-write'

/** 真实内核与执行器，只把 Codex 换成假进程；每次执行依次使用一个剧本。 */
const steerFixture = async (
  scripts: ServerScript[],
  permission: Permission = 'workspace-write',
) => {
  const temporary = ownedTempDirectory('weftpilot-steer-')
  const servers: ReturnType<typeof fakeAppServer>[] = []
  const prompts: string[] = []

  const kernel = await localKernelFixture((options: RunCliOptions) => {
    prompts.push(options.prompt)
    const directory = join(temporary.directory, String(servers.length))
    mkdirSync(directory)
    const server = fakeAppServer(directory, scripts[servers.length])
    servers.push(server)
    // 是否支持双向执行由真实适配器按角色权限决定。
    const { interactivePlan, ...adapter } = server.adapter
    return executeWithLiveInput({
      ...options,
      adapter: {
        ...adapter,
        ...(options.adapter.interactivePlan?.() ? { interactivePlan } : {}),
      },
    })
  })

  const roleId = await kernel.command({
    type: 'role.save',
    expectedVersion: 0,
    name: '插话测试',
    responsibility: '执行',
    cli: 'codex',
    model: '',
    permission,
  })

  const taskId = await kernel.command({
    type: 'task.create',
    projectId: kernel.projectId,
    roleId,
    title: '插话',
    goal: '完成目标',
    acceptanceCriteria: '状态正确',
  })

  const task = async () =>
    (await kernel.snapshot()).tasks.find((item) => item.id === taskId)!

  const start = async () =>
    kernel.command({
      type: 'run.start',
      taskId,
      expectedVersion: (await task()).version,
    })

  const steer = (runId: string, text: string, id: string = randomUUID()) =>
    kernel.command({ type: 'run.steer', runId, message: { id, text } })

  const states = async () =>
    (await task()).supplements?.map((entry) => entry.delivery?.state)

  return {
    ...kernel,
    servers,
    prompts,
    task,
    start,
    steer,
    states,
    /** 模型已经开始工作。 */
    working: () => until(() => !!servers.at(-1)?.calls('turn/start').length),
    cleanup: async () => {
      await kernel.cleanup()
      temporary.remove()
    },
  }
}

const working: ServerScript = { 'turn/start': [{ started: true }] }

const finishAfterSteer: ServerScript = {
  ...working,
  'turn/steer': [
    { reply: {} },
    { echo: true },
    { wait: 150 },
    { answer: ['a', '已按补充完成'] },
    { end: 'completed' },
  ],
}

test('执行中插话：先保存再送入，确认送达后不再随下次执行重发', async () => {
  const f = await steerFixture([finishAfterSteer, answering('继续')])
  try {
    const runId = await f.start()
    await f.working()
    const id = randomUUID()
    await f.steer(runId, '请先看测试', id)
    // 回执丢失后客户端会用新的命令键重发同一条消息。
    await f.steer(runId, '请先看测试', id)
    await assert.rejects(f.steer(runId, '不同内容', id), /IDEMPOTENCY_CONFLICT/)

    const run = await waitForRun(f.kernel, runId)
    assert.equal(run.status, 'succeeded')
    assert.deepEqual(await f.states(), ['delivered'])
    assert.equal((await f.task()).status, 'in_review')

    const sent = f.servers[0]!.calls('turn/steer')
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.params!.clientUserMessageId, id)
    assert.match(JSON.stringify(sent[0]!.params!.input), /请先看测试/)
    assert.match(JSON.stringify(sent[0]!.params!.input), /不能代替审批/)

    // 执行结束后重复提交同样不会再次写入。
    await f.steer(runId, '请先看测试', id)
    await f.steer(runId, '接着做下一步')
    assert.equal((await f.task()).status, 'ready')
    await waitForRun(f.kernel, await f.start())
    assert.match(f.prompts[1]!, /接着做下一步/)
    assert.doesNotMatch(f.prompts[1]!, /请先看测试/)
    await assert.rejects(f.steer(runId, '发给旧执行'), /STALE_RUN/)
  } finally {
    await f.cleanup()
  }
})

test('模型开始之前收到的消息先保存，开始后按顺序送入', async () => {
  const f = await steerFixture([
    {
      ...finishAfterSteer,
      'thread/start': [
        { wait: 300 },
        { reply: { thread: { id: 'thread-1' } } },
      ],
      'turn/start': [
        { started: true },
        { wait: 400 },
        { answer: ['a', '好'] },
        { end: 'completed' },
      ],
      'turn/steer': [{ reply: {} }, { echo: true }],
    },
  ])

  try {
    const runId = await f.start()
    await until(() => !!f.servers[0]?.calls('thread/start').length)
    await f.steer(runId, '第一条')
    await f.steer(runId, '第二条')
    assert.deepEqual(await f.states(), ['pending', 'pending'])
    await waitForRun(f.kernel, runId)
    assert.deepEqual(await f.states(), ['delivered', 'delivered'])
    assert.deepEqual(
      f.servers[0]!.calls('turn/steer').map(
        (entry) => /第.条/.exec(JSON.stringify(entry.params))?.[0],
      ),
      ['第一条', '第二条'],
    )
  } finally {
    await f.cleanup()
  }
})

test('插话时 turn 刚好结束：消息留到下次执行，对话回到可执行', async () => {
  const f = await steerFixture([
    {
      ...working,
      'turn/steer': [
        { answer: ['a', '刚好完成'] },
        { end: 'completed' },
        { refuse: 'no active turn to steer' },
      ],
    },
    answering('处理补充'),
  ])

  try {
    const runId = await f.start()
    await f.working()
    await f.steer(runId, '晚到的补充')
    assert.equal((await waitForRun(f.kernel, runId)).status, 'succeeded')
    assert.deepEqual(await f.states(), ['deferred'])
    assert.equal((await f.task()).status, 'ready')
    await waitForRun(f.kernel, await f.start())
    assert.match(f.prompts[1]!, /晚到的补充/)
    assert.doesNotMatch(f.prompts[1]!, /可能已经收到/)
    assert.equal((await f.task()).status, 'in_review')
  } finally {
    await f.cleanup()
  }
})

test('进程在送入途中退出：标为不确定，下次执行带上并提醒不要重复处理', async () => {
  const f = await steerFixture([
    { ...working, 'turn/steer': [{ exit: 0 }] },
    answering('核对后继续'),
  ])

  try {
    const runId = await f.start()
    await f.working()
    await f.steer(runId, '删除旧文件')
    assert.equal((await waitForRun(f.kernel, runId)).status, 'failed')
    assert.deepEqual(await f.states(), ['uncertain'])
    assert.equal(f.servers[0]!.execUsed(), false)
    await waitForRun(f.kernel, await f.start())
    assert.match(
      f.prompts[1]!,
      /删除旧文件\n（这条消息在上次执行中可能已经收到/,
    )
  } finally {
    await f.cleanup()
  }
})

test('停止执行后到达的消息不再送入，留给下次', async () => {
  const f = await steerFixture([
    { ...working, 'turn/interrupt': [{ wait: 300 }, { end: 'interrupted' }] },
  ])

  try {
    const runId = await f.start()
    await f.working()

    const { version } = (await f.snapshot()).runs.find(
      (item) => item.id === runId,
    )!

    await f.command({ type: 'run.stop', runId, expectedVersion: version })
    await f.steer(runId, '停止后的消息')
    assert.deepEqual(await f.states(), ['deferred'])
    assert.equal((await waitForRun(f.kernel, runId)).status, 'stopped')
    assert.equal(f.servers[0]!.calls('turn/steer').length, 0)
  } finally {
    await f.cleanup()
  }
})

for (const [name, permission, script] of [
  ['只读角色', 'read-only', {}],
  [
    '开始前改用 exec 的可写角色',
    'workspace-write',
    { 'thread/start': [{ refuse: 'broken' }] },
  ],
] as [string, Permission, ServerScript][])
  test(`${name}使用 exec：插话直接留给下次执行`, async () => {
    const f = await steerFixture([script], permission)
    try {
      const runId = await f.start()
      const run = await waitForRun(f.kernel, runId)
      assert.equal(run.status, 'succeeded')
      assert.equal(f.servers[0]!.execUsed(), true)
      assert.equal(
        f.servers[0]!.starts().length,
        permission === 'read-only' ? 0 : 1,
      )
      await f.steer(runId, '下次再说')
      assert.deepEqual(await f.states(), ['deferred'])

      const database = new DatabaseSync(
        join(f.dataDirectory, 'kernel.sqlite'),
        { readOnly: true },
      )

      const fallbacks = database
        .prepare(
          "SELECT 1 FROM workspace_events WHERE type='run.activity' AND json_extract(data,'$.label')='fallback:open_rejected'",
        )
        .all().length

      database.close()
      assert.equal(fallbacks, permission === 'read-only' ? 0 : 1)
    } finally {
      await f.cleanup()
    }
  })

test('内核异常退出后：没写出的消息留给下次，写出过的标为不确定', () => {
  const { store, run } = workspaceFixture()
  const at = new Date().toISOString()

  const entry = (state: SupplementDeliveryState) => ({
    id: randomUUID(),
    text: state,
    createdAt: at,
    delivery: { runId: run.id, state, updatedAt: at },
  })

  const task = store.get('tasks', run.taskId, taskSchema)
  store.transaction(() =>
    store.updateTask({
      ...task,
      version: task.version + 1,
      supplements: [entry('pending'), entry('sending'), entry('delivered')],
    }),
  )
  recoverLiveInput(new WorkspaceStore(store.database))

  const recovered = store.get('tasks', run.taskId, taskSchema)
  assert.deepEqual(
    recovered.supplements?.map((item) => item.delivery?.state),
    ['deferred', 'uncertain', 'delivered'],
  )
})

test('换 CLI 时，执行中已送达的插话归入历史，不当成本轮要求', async () => {
  const f = await steerFixture([finishAfterSteer, answering('接手完成')])
  try {
    const runId = await f.start()
    await f.working()
    await f.steer(runId, '请先看测试')
    await waitForRun(f.kernel, runId)
    assert.deepEqual(await f.states(), ['delivered'])

    await f.command({
      type: 'task.updateRunInput',
      taskId: (await f.task()).id,
      expectedVersion: (await f.task()).version,
      cli: 'agy',
      supplement: { id: randomUUID(), text: '改由你接手' },
    })
    const next = await waitForRun(f.kernel, await f.start())
    assert.equal(next.roleSnapshot.cli, 'agy')

    const [history, request] = f.prompts[1]!.split('历史结束。本轮用户要求：')
    assert.match(history!, /请先看测试/)
    assert.match(request!.split('\n', 1)[0]!, /^改由你接手$/)
  } finally {
    await f.cleanup()
  }
})

test('只读角色不能换到无法保证只读的 agy', async () => {
  const f = await steerFixture([answering('完成')], 'read-only')
  try {
    await waitForRun(f.kernel, await f.start())
    const before = await f.task()
    await assert.rejects(
      f.command({
        type: 'task.updateRunInput',
        taskId: before.id,
        expectedVersion: before.version,
        cli: 'agy',
        supplement: { id: randomUUID(), text: '换引擎' },
      }),
      /CAPABILITY_UNSUPPORTED/,
    )
    assert.deepEqual(await f.task(), before)
  } finally {
    await f.cleanup()
  }
})
