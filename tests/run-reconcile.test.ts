import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { runSchema, taskSchema } from '../src/kernel/business-contracts.js'
import { LocalScheduler } from '../src/kernel/local-scheduler.js'
import {
  classifyProcess,
  inspectRunProcess,
  type ProcessProbe,
} from '../src/kernel/run-process-evidence.js'
import { prepareRunReconcile } from '../src/kernel/run-reconcile.js'
import { createTaskRun, prepareRunCommand } from '../src/kernel/run-commands.js'
import { executeQueuedRun } from '../src/kernel/run-execution.js'
import { workspaceFixture } from './helpers/run-fixture.js'
import { idleProcess, orphanedProcess } from './helpers/process-fixture.js'

type Fixture = ReturnType<typeof workspaceFixture>

/** 写入崩溃瞬间会留在数据库里的状态；segment 缺省表示尚未提交“运行中”。 */
const crash = (
  { store, run }: Fixture,
  input: {
    status: 'preparing' | 'running' | 'stopping'
    segment?: { pid: number | null; startedAt: string | null }
  },
) =>
  store.transaction(() => {
    const { segment } = input
    if (segment)
      store.database
        .prepare(
          'INSERT INTO execution_segments(id,run_id,pid,started_at) VALUES(?,?,?,?)',
        )
        .run(run.id, run.id, segment.pid, segment.startedAt)
    store.updateRun({
      ...run,
      version: 2,
      status: input.status,
      processState: segment ? 'active' : 'not_started',
    })
  })

const recover = ({ store }: Fixture) => {
  const scheduler = new LocalScheduler({
    store,
    dataDirectory: 'unused',
    execute: async () => assert.fail('恢复和对账都不得启动 CLI'),
  })

  scheduler.recover()
  return scheduler
}

const current = ({ store, run }: Fixture) =>
  store.get('runs', run.id, runSchema)

const reconcile = (
  fixture: Fixture,
  input: { probe?: ProcessProbe; note?: string; expectedVersion?: number } = {},
) =>
  fixture.store.transaction(
    prepareRunReconcile({
      store: fixture.store,
      command: {
        type: 'run.reconcile',
        runId: fixture.run.id,
        expectedVersion: input.expectedVersion ?? current(fixture).version,
        confirmation: 'process_ended',
        ...(input.note ? { note: input.note } : {}),
      },
      ...(input.probe ? { probe: input.probe } : {}),
    }),
  )

const auditEvents = ({ store, run }: Fixture) =>
  store.database
    .prepare(
      "SELECT data FROM workspace_events WHERE aggregate_id=? AND type='run.reconciled'",
    )
    .all(run.id)
    .map((row) => JSON.parse(String(row.data)) as Record<string, unknown>)

const assertReleased = (fixture: Fixture) => {
  const run = current(fixture)
  assert.equal(run.status, 'interrupted')
  assert.equal(run.processState, 'confirmed_ended')
  assert.ok(run.endedAt)

  const task = fixture.store.get('tasks', run.taskId, taskSchema)
  assert.equal(task.status, 'ready')
  assert.equal(fixture.store.list('runs', runSchema).length, 1)
  assert.equal(
    fixture.database
      .prepare(
        'SELECT COUNT(*) AS n FROM execution_segments WHERE run_id=? AND ended_at IS NULL',
      )
      .get(run.id)?.n,
    0,
  )
}

test('准备阶段崩溃且没有执行段：启动即按中断收尾并留下系统审计，不启动 CLI', async () => {
  for (const status of ['preparing', 'stopping'] as const) {
    const fixture = workspaceFixture()
    try {
      crash(fixture, { status })
      const scheduler = recover(fixture)
      assertReleased(fixture)
      assert.deepEqual(auditEvents(fixture)[0], {
        id: fixture.run.id,
        version: 3,
        previousStatus: status,
        confirmedBy: { channel: 'kernel', identity: 'system' },
        evidence: 'not_started',
        note: '',
      })
      await scheduler.shutdown()
    } finally {
      fixture.database.close()
    }
  }
})

test('续接段在准备阶段崩溃时，已结束的旧段不算本段进程证据', async () => {
  const fixture = workspaceFixture()
  const { store, run } = fixture
  try {
    const at = new Date().toISOString()
    store.database
      .prepare(
        "INSERT INTO execution_segments(id,run_id,pid,started_at,ended_at,session_id,status) VALUES(?,?,?,?,?,'s','ended')",
      )
      .run(run.id, run.id, process.pid, at, at)
    store.transaction(() =>
      store.updateRun({
        ...run,
        version: 2,
        status: 'preparing',
        continuation: { requestId: randomUUID(), sessionId: 's', prompt: 'p' },
      }),
    )
    const scheduler = recover(fixture)
    assertReleased(fixture)
    assert.equal(current(fixture).continuation, null)
    await scheduler.shutdown()
  } finally {
    fixture.database.close()
  }
})

test('“运行中”先于 CLI 调用提交：执行端口被调用时执行段已经落库', async () => {
  const fixture = workspaceFixture()
  const { store, run } = fixture
  try {
    store.transaction(() =>
      store.updateRun({ ...run, version: 2, workspaceMode: 'shared' }),
    )
    // 共享目录模式不建立工作树；目录取测试进程自己的工作目录，仅作只读校验。
    const project = store.database.prepare('SELECT data FROM projects').get()
    store.database.prepare('UPDATE projects SET data=?').run(
      JSON.stringify({
        ...JSON.parse(String(project?.data)),
        repositoryPath: process.cwd(),
        gitAtRegistration: false,
      }),
    )
    store.transaction(() =>
      store.updateRun({
        ...run,
        version: 3,
        workspaceMode: 'shared',
        workDirectory: process.cwd(),
      }),
    )
    let observed: unknown
    await executeQueuedRun(
      {
        store,
        runId: run.id,
        dataDirectory: 'unused',
        controller: new AbortController(),
      },
      async () => {
        observed = [
          current(fixture).status,
          store.database
            .prepare('SELECT COUNT(*) AS n FROM execution_segments')
            .get()?.n,
        ]
        return { answer: 'ok' }
      },
    )
    assert.deepEqual(observed, ['running', 1])
    assert.equal(current(fixture).status, 'succeeded')
  } finally {
    fixture.database.close()
  }
})

test(
  '真实进程仍在运行时拒绝确认；同一进程退出后才接受，并保留确认人、依据和备注',
  { timeout: 90_000 },
  async () => {
    const fixture = workspaceFixture()
    const child = idleProcess()
    try {
      crash(fixture, { status: 'running', segment: child })
      const scheduler = recover(fixture)
      const uncertain = current(fixture)
      assert.equal(uncertain.processState, 'uncertain')
      assert.throws(() => reconcile(fixture), /RUN_PROCESS_ALIVE/)
      assert.deepEqual(current(fixture), uncertain)
      assert.equal(auditEvents(fixture).length, 0)

      await child.stop()
      reconcile(fixture, { note: '已在任务管理器核对' })
      assertReleased(fixture)
      assert.deepEqual(auditEvents(fixture), [
        {
          id: fixture.run.id,
          version: uncertain.version + 1,
          previousStatus: 'running',
          confirmedBy: { channel: 'desktop', identity: 'local-owner' },
          evidence: 'ended',
          note: '已在任务管理器核对',
        },
      ])
      await scheduler.shutdown()
    } finally {
      await child.stop()
      fixture.database.close()
    }
  },
)

test(
  '根进程已退出但它创建的子进程仍在运行，同样拒绝确认',
  { timeout: 90_000 },
  async () => {
    const fixture = workspaceFixture()
    const orphan = await orphanedProcess()
    try {
      crash(fixture, { status: 'running', segment: orphan })
      const scheduler = recover(fixture)
      assert.throws(() => reconcile(fixture), /RUN_PROCESS_ALIVE/)
      await orphan.stop()
      reconcile(fixture)
      assertReleased(fixture)
      await scheduler.shutdown()
    } finally {
      await orphan.stop()
      fixture.database.close()
    }
  },
)

test('没有登记 PID 或系统查询失败时归属不明：不自动放行，接受所有者确认', () => {
  const missing = workspaceFixture()
  const broken = workspaceFixture()
  try {
    crash(missing, {
      status: 'running',
      segment: { pid: null, startedAt: null },
    })
    recover(missing)
    assert.equal(current(missing).processState, 'uncertain')
    reconcile(missing, { probe: () => assert.fail('没有 PID 不应查询系统') })
    assertReleased(missing)
    assert.equal(auditEvents(missing)[0]?.evidence, 'unknown')

    crash(broken, {
      status: 'running',
      segment: { pid: process.pid, startedAt: new Date().toISOString() },
    })
    recover(broken)
    reconcile(broken, {
      probe: () => {
        throw new Error('probe unavailable')
      },
    })
    assertReleased(broken)
    assert.equal(auditEvents(broken)[0]?.evidence, 'unknown')
  } finally {
    missing.database.close()
    broken.database.close()
  }
})

test('PID 与创建时间必须同时吻合；复用、重启和时钟矛盾分别归类', () => {
  const startedAt = 1_800_000_000_000
  const minute = 60_000

  const root = (offset: number) => ({
    pid: 10,
    owner: 1,
    createdAt: startedAt + offset,
  })

  const child = (offset: number) => ({
    pid: 11,
    owner: 10,
    createdAt: startedAt + offset,
  })

  const classify = (
    observed: ReturnType<typeof root>[],
    bootedAt = startedAt - 60 * minute,
  ) => classifyProcess({ pid: 10, startedAt, observed, bootedAt })

  assert.equal(classify([]), 'ended')
  assert.equal(classify([root(-50)]), 'alive')
  // 同号进程在登记之后才创建，是复用；它自己的子进程不算本次执行。
  assert.equal(classify([root(5 * minute)]), 'ended')
  assert.equal(classify([root(5 * minute), child(6 * minute)]), 'ended')
  assert.equal(classify([root(5 * minute), child(minute)]), 'alive')
  assert.equal(classify([child(minute)]), 'alive')
  // 超出单段时限才出现的后代，可能属于曾复用该 PID 的其他程序。
  assert.equal(classify([child(90 * minute)]), 'unknown')
  // 早于登记很久的同号进程与“由我们创建”矛盾，说明时钟被调整过。
  assert.equal(classify([root(-10 * minute)]), 'unknown')
  // 重启后的同号父进程与本次执行无关。
  assert.equal(classify([child(10 * minute)], startedAt + 5 * minute), 'ended')
})

test('非待确认返回 RUN_NOT_UNCERTAIN，版本不符返回 VERSION_CONFLICT，均不查询进程', () => {
  const fixture = workspaceFixture()
  const probe = () => assert.fail('应在查询系统之前拒绝')
  try {
    assert.throws(() => reconcile(fixture, { probe }), /RUN_NOT_UNCERTAIN/)
    crash(fixture, {
      status: 'running',
      segment: { pid: process.pid, startedAt: new Date().toISOString() },
    })
    recover(fixture)
    assert.throws(
      () => reconcile(fixture, { probe, expectedVersion: 1 }),
      /VERSION_CONFLICT/,
    )
    reconcile(fixture, { probe: () => [] })
    assert.throws(() => reconcile(fixture, { probe }), /RUN_NOT_UNCERTAIN/)
  } finally {
    fixture.database.close()
  }
})

test('重复启动不改写仍待确认的记录；对账后可创建新 Run，旧记录保持中断', () => {
  const fixture = workspaceFixture()
  const { store } = fixture
  try {
    crash(fixture, {
      status: 'stopping',
      segment: { pid: process.pid, startedAt: new Date().toISOString() },
    })
    recover(fixture)
    const uncertain = current(fixture)
    recover(fixture)
    assert.deepEqual(current(fixture), uncertain)
    assert.throws(
      () =>
        prepareRunCommand({
          store,
          dataDirectory: 'unused',
          command: {
            type: 'run.retry',
            runId: uncertain.id,
            expectedVersion: uncertain.version,
          },
        }),
      /RUN_ACTIVE|STATE_UNCERTAIN/,
    )

    reconcile(fixture, { probe: () => [] })
    const task = store.get('tasks', uncertain.taskId, taskSchema)
    // 角色就绪检查与对账无关，这里直接验证任务状态允许建立下一次执行。
    store.transaction(() =>
      store.updateTask({
        ...task,
        version: task.version + 1,
        purpose: 'role_trial',
      }),
    )

    const next = store.transaction(() =>
      createTaskRun({
        store,
        task: store.get('tasks', task.id, taskSchema),
        baselineCommit: 'a'.repeat(40),
        dataDirectory: 'unused',
      }),
    )

    assert.equal(
      store.get('runs', next.id, runSchema).retryOfRunId,
      uncertain.id,
    )
    assert.equal(current(fixture).status, 'interrupted')
  } finally {
    fixture.database.close()
  }
})

test('准备阶段主动标记的待确认没有进程证据，由所有者确认而非启动时自动放行', () => {
  const fixture = workspaceFixture()
  const { store, run } = fixture
  try {
    store.transaction(() =>
      store.updateRun({
        ...run,
        version: 2,
        status: 'preparing',
        processState: 'uncertain',
      }),
    )
    recover(fixture)
    assert.equal(current(fixture).processState, 'uncertain')
    assert.equal(
      inspectRunProcess({ store, run: current(fixture) }),
      'not_started',
    )
    reconcile(fixture)
    assertReleased(fixture)
  } finally {
    fixture.database.close()
  }
})
