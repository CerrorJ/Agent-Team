import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { BusinessCommand } from '../src/kernel/business-contracts.js'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { fulfillTrial } from './helpers/role-trial-fixture.js'
import { enableTestRole } from './helpers/team-fixture.js'

const profile = (cli: 'codex' | 'claude') => ({
  type: 'model.save' as const,
  expectedVersion: 0,
  name: `测试 ${cli} 配置`,
  cli,
  provider: 'cli-managed' as const,
  baseUrl: '',
  credentialRef: null,
  model: 'configured-model',
  reasoningEffort: '' as const,
})

test('任务补充与同 CLI 模型按 Run 固定，旧执行、角色配置和回执保持可追溯', async () => {
  const executions: Array<{ prompt: string; model: string | undefined }> = []

  const fixture = await localKernelFixture(async (options) => {
    const trial = fulfillTrial(options)
    if (trial) return trial
    executions.push({
      prompt: options.prompt,
      model: options.env?.OPENAI_MODEL,
    })
    return { answer: '接口回归专用交付' }
  })

  try {
    const roleId = await enableTestRole(fixture, '输入验证角色')

    const taskId = await fixture.command({
      type: 'task.create',
      projectId: fixture.projectId,
      roleId,
      title: '任务级输入验证',
      goal: '保持仓库原有权限',
      acceptanceCriteria: '按固定输入核验',
    })

    const firstProfile = await fixture.command(profile('codex'))
    const invalidProfile = await fixture.command(profile('claude'))

    const update = {
      type: 'task.updateRunInput',
      taskId,
      expectedVersion: 1,
      supplement: { id: randomUUID(), text: '第一条补充' },
      modelProfileRef: { id: firstProfile, version: 1 },
    } satisfies BusinessCommand

    await assert.rejects(
      fixture.command({
        ...update,
        modelProfileRef: { id: invalidProfile, version: 1 },
      }),
      /CLI_MODEL_MISMATCH/,
    )
    const key = randomUUID()
    await fixture.command(update, key)
    await fixture.command(update, key)
    await fixture.command(update)
    assertLocalInputEvent(fixture.dataDirectory, taskId)
    await assert.rejects(
      fixture.command({
        ...update,
        supplement: { ...update.supplement, text: '不同正文' },
      }),
      /IDEMPOTENCY_CONFLICT/,
    )
    await assert.rejects(
      fixture.command({
        ...update,
        supplement: { id: randomUUID(), text: '并发旧版本' },
      }),
      /VERSION_CONFLICT/,
    )
    await fixture.command({
      ...profile('codex'),
      id: firstProfile,
      expectedVersion: 1,
      model: 'later-model-version',
    })

    const runId = await fixture.command({
      type: 'run.start',
      taskId,
      expectedVersion: 2,
    })

    const first = await waitForRun(fixture.kernel, runId)
    assert.equal(first.status, 'succeeded')
    assert.equal(first.roleSnapshot.model, 'configured-model')
    assert.equal(first.roleSnapshot.modelProfileSnapshot?.version, 1)
    assert.deepEqual(
      first.supplementSnapshot?.map((item) => item.text),
      ['第一条补充'],
    )
    assert.match(executions[0]?.prompt ?? '', /任务所有者补充[\s\S]*第一条补充/)
    assert.equal(executions[0]?.model, 'configured-model')

    const state = await fixture.snapshot()
    const task = state.tasks.find((item) => item.id === taskId)!
    const delivery = state.deliveries.find((item) => item.runId === runId)!
    await fixture.command({
      type: 'task.updateRunInput',
      taskId,
      expectedVersion: task.version,
      supplement: update.supplement,
      modelProfileRef: null,
    })

    const reset = (await fixture.snapshot()).tasks.find(
      (item) => item.id === taskId,
    )!

    assert.equal(reset.runModelProfileRef, null)
    assert.equal(reset.supplements?.length, 1)
    await fixture.command({
      type: 'task.updateRunInput',
      taskId,
      expectedVersion: reset.version,
      supplement: { id: randomUUID(), text: '只供下次执行的补充' },
    })
    await fixture.command({
      type: 'delivery.accept',
      deliveryId: delivery.id,
      expectedTaskVersion: reset.version + 1,
      decision: 'returned',
      reason: '核验下次执行的输入',
    })

    const retryId = await fixture.command({
      type: 'run.retry',
      runId,
      expectedVersion: first.version,
    })

    const retry = await waitForRun(fixture.kernel, retryId)
    assert.equal(retry.status, 'succeeded')
    assert.deepEqual(
      retry.supplementSnapshot?.map((item) => item.text),
      ['第一条补充', '只供下次执行的补充'],
    )
    assert.equal(retry.roleSnapshot.model, '')
    assert.match(executions[1]?.prompt ?? '', /只供下次执行的补充/)
    assert.equal(executions[1]?.model, undefined)
    const latest = await fixture.snapshot()
    assert.deepEqual(
      latest.runs.find((item) => item.id === runId),
      first,
    )
    assert.equal(latest.roles.find((role) => role.id === roleId)?.model, '')
  } finally {
    await fixture.cleanup()
  }
})

const assertLocalInputEvent = (dataDirectory: string, taskId: string) => {
  const database = new DatabaseSync(join(dataDirectory, 'kernel.sqlite'), {
    readOnly: true,
  })

  try {
    const event = database
      .prepare(
        `SELECT e.data, o.event_id AS notification
       FROM workspace_events e LEFT JOIN notification_outbox o ON e.id=o.event_id
       WHERE e.aggregate_id=? AND e.type='task.run_input_changed'`,
      )
      .get(taskId)

    assert.ok(event)
    assert.deepEqual(JSON.parse(String(event.data)), { id: taskId, version: 2 })
    assert.equal(event.notification, null)
  } finally {
    database.close()
  }
}
