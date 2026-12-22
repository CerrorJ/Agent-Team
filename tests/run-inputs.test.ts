import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { workspaceFixture } from './helpers/run-fixture.js'
import { runInputContext } from '../src/kernel/run-inputs.js'
import { taskSchema } from '../src/kernel/business-contracts.js'

/** 每项为 [答复, 是否直接依赖]，按输入顺序落库；只构造交付记录，不代表真实执行。 */
const contextFor = (upstream: [string, boolean][], shared = false) => {
  const { database, store, run } = workspaceFixture()
  try {
    const task = store.get('tasks', run.taskId, taskSchema)

    const items = upstream.map(([answer, direct], index) => ({
      answer,
      direct,
      title: `上游${index}`,
      taskId: randomUUID(),
      deliveryId: randomUUID(),
    }))

    store.transaction(() => {
      for (const item of items) {
        store.addTask({ ...task, id: item.taskId, title: item.title })
        const runId = randomUUID()
        store.addRun({ ...run, id: runId, taskId: item.taskId })
        store.addDelivery({
          id: item.deliveryId,
          version: 1,
          runId,
          taskId: item.taskId,
          answer: item.answer,
          diff: '',
          headCommit: '',
          createdAt: run.createdAt,
        })
      }
      store.updateTask({
        ...task,
        version: task.version + 1,
        dependencyTaskIds: items
          .filter((item) => item.direct)
          .map((item) => item.taskId),
      })
    })

    const context = runInputContext(store, {
      ...run,
      ...(shared ? { workspaceMode: 'shared' as const } : {}),
      inputDeliveryIds: items.map((item) => item.deliveryId),
    })

    for (const item of items)
      assert.ok(
        context.includes(
          `已验收上游交付 ${item.deliveryId}（${item.title} / v1）`,
        ),
      )
    assert.ok(context.length <= 20_000, `总长 ${context.length}`)
    return context
  } finally {
    database.close()
  }
}

const count = (text: string, character: string) =>
  text.split(character).length - 1

test('未超限时原样提供全部上游答复，不加截断说明', () => {
  const context = contextFor([
    ['甲', false],
    ['乙', true],
  ])

  assert.match(context, /甲/)
  assert.match(context, /乙/)
  assert.doesNotMatch(context, /截断/)
})

test('靠前的长答复不再挤掉直接上游', () => {
  const context = contextFor([
    ['甲'.repeat(30_000), false],
    ['乙'.repeat(8_000), true],
  ])

  assert.equal(count(context, '乙'), 8_000)
  const kept = count(context, '甲')
  assert.ok(kept > 10_000)
  assert.ok(context.includes(`[本项已截断：保留前 ${kept} / 30000 字符]`))
  assert.equal(count(context, '本项已截断'), 1)
})

test('多个直接依赖按需均分，短答复的余量让给长答复，间接上游仍保留标题', () => {
  const context = contextFor([
    ['甲'.repeat(9_000), false],
    ['乙'.repeat(30_000), true],
    ['丙'.repeat(1_000), true],
    ['丁'.repeat(30_000), true],
  ])

  assert.equal(count(context, '丙'), 1_000)
  assert.ok(count(context, '乙') > 8_000)
  assert.ok(Math.abs(count(context, '乙') - count(context, '丁')) <= 1)
  assert.match(context, /本项已截断：保留前 0 \/ 9000 字符/)
})

test('十二项上游全部超长仍不越过总上限，且不切开代理对', () => {
  const context = contextFor(
    Array.from({ length: 12 }, (_, index) => [
      `${'x'.repeat(index)}${'😀'.repeat(10_000)}`,
      true,
    ]),
  )

  assert.equal(count(context, '本项已截断'), 12)
  // u 标志下只有落单的代理项才会匹配。
  assert.doesNotMatch(context, /\p{Surrogate}/u)
  assert.match(context, /当前隔离目录/)
})

test('共享目录的截断说明不声称存在隔离目录', () => {
  const context = contextFor([['甲'.repeat(30_000), true]], true)
  assert.doesNotMatch(context, /隔离目录/)
  assert.match(context, /当前项目目录/)
})
