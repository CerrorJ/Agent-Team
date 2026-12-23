import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
  CompactCliSessionOptions,
  CompactCliSessionResult,
} from '../src/cli/native-compact.js'
import { createKernel } from '../src/kernel/kernel.js'
import { answers, appToolFixture } from './helpers/app-tool-fixture.js'
import { readSnapshot } from './helpers/local-kernel-fixture.js'
import { until } from './helpers/scheduler-fixture.js'

type Compact = (
  options: CompactCliSessionOptions,
) => Promise<CompactCliSessionResult>

const sessions = (compact: Compact) => ({ compact, list: async () => [] })

const compactable = async (compact: Compact) => {
  const calls: CompactCliSessionOptions[] = []

  const fixture = await appToolFixture([answers('第一轮'), answers('第二轮')], {
    sessions: sessions((options) => {
      calls.push(options)
      return compact(options)
    }),
  })

  const taskId = await fixture.openTask(await fixture.saveRole())

  const request = async (instructions?: string) =>
    fixture.command({
      type: 'task.compact',
      taskId,
      expectedVersion: (await fixture.task(taskId)).version,
      ...(instructions ? { instructions } : {}),
    })

  const finished = async () => {
    await until(
      async () => (await fixture.task(taskId)).compaction?.status !== 'running',
    )
    return (await fixture.task(taskId)).compaction!
  }

  return { ...fixture, compactions: calls, taskId, request, finished }
}

test('整理沿用原会话与目录，不产生执行或交付，也不改变任务状态', async () => {
  const f = await compactable(async ({ sessionId }) => ({
    sessionId,
    compacted: true,
  }))

  try {
    await assert.rejects(f.request(), /COMPACTION_SESSION_MISSING/)
    const first = await f.settled(await f.start(f.taskId))
    await f.request('保留接口约定')
    const compaction = await f.finished()
    assert.equal(compaction.status, 'succeeded')
    assert.equal(compaction.runId, first.id)
    assert.ok(compaction.endedAt)
    assert.equal(f.compactions[0]!.sessionId, 'session-1')
    assert.equal(f.compactions[0]!.cwd, first.workDirectory)
    assert.equal(f.compactions[0]!.instructions, '保留接口约定')

    const snapshot = await f.snapshot()
    assert.equal(snapshot.runs.length, 1)
    assert.equal(snapshot.deliveries.length, 1)
    assert.equal((await f.task(f.taskId)).status, 'in_review')
  } finally {
    await f.cleanup()
  }
})

test('整理期间不能继续执行、重复整理或删除；完成后接着用同一会话', async () => {
  const release: ((result: CompactCliSessionResult) => void)[] = []

  const f = await compactable(
    () => new Promise((resolve) => release.push(resolve)),
  )

  try {
    const first = await f.settled(await f.start(f.taskId))
    await f.request()
    await until(() => release.length === 1)
    await assert.rejects(f.request(), /COMPACTION_RUNNING/)
    const version = (await f.task(f.taskId)).version
    await assert.rejects(
      f.command({
        type: 'task.archive',
        taskId: f.taskId,
        expectedVersion: version,
      }),
      /COMPACTION_RUNNING/,
    )
    await f.command({
      type: 'delivery.accept',
      deliveryId: (await f.snapshot()).deliveries[0]!.id,
      expectedTaskVersion: version,
      decision: 'returned',
      reason: '继续',
    })
    await assert.rejects(f.start(f.taskId), /COMPACTION_RUNNING/)
    release[0]!({ sessionId: 'session-1', compacted: false })
    assert.equal((await f.finished()).status, 'skipped')
    const second = await f.settled(await f.start(f.taskId))
    assert.equal(second.resume?.sessionId, 'session-1')
    assert.equal(second.resume?.sourceRunId, first.id)
  } finally {
    await f.cleanup()
  }
})

test('整理失败只记录原因，对话仍可继续；原始报错不写入数据', async () => {
  const f = await compactable(async () => {
    throw new Error('私有路径 C:/secret')
  })

  try {
    await f.settled(await f.start(f.taskId))
    await f.request()
    const compaction = await f.finished()
    assert.equal(compaction.status, 'failed')
    assert.equal(compaction.code, 'COMPACTION_FAILED')
    assert.doesNotMatch(JSON.stringify(await f.snapshot()), /secret/)
  } finally {
    await f.cleanup()
  }
})

test('退出会终止进行中的整理并记为中断，重启后不会再次整理', async () => {
  const f = await compactable(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('cancelled')))
      }),
  )

  try {
    await f.settled(await f.start(f.taskId))
    await f.request()
    await until(() => f.compactions.length === 1)
    await f.kernel.shutdown()

    let repeated = 0

    const restarted = createKernel({
      dataDirectory: f.dataDirectory,
      sourceCommit: 'a'.repeat(40),
      sessions: sessions(async ({ sessionId }) => {
        repeated++
        return { sessionId, compacted: true }
      }),
    })

    const [task] = (await readSnapshot(restarted)).tasks
    assert.equal(task!.compaction?.status, 'failed')
    assert.equal(task!.compaction?.code, 'COMPACTION_INTERRUPTED')
    assert.equal(repeated, 0)
    await restarted.shutdown()
  } finally {
    await f.cleanup()
  }
})
