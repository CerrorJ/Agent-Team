import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import {
  taskTimelinePageSchema,
  runSchema,
  type TaskTimelineInput,
} from '../src/kernel/protocol.js'
import type { EmbeddedKernel } from '../src/kernel/kernel.js'
import { teamFixture, teamPlan, acceptTask } from './helpers/team-fixture.js'
import { waitForRun } from './helpers/local-kernel-fixture.js'
import { WorkspaceStore } from '../src/kernel/workspace-store.js'

const timeline = async (kernel: EmbeddedKernel, input: TaskTimelineInput) => {
  const response = await kernel.dispatch({
    protocolVersion: 1,
    requestId: randomUUID(),
    method: 'workspace.taskTimeline',
    input,
  })

  if (response.status === 'rejected') throw new Error(response.error.code)

  return taskTimelinePageSchema.parse(response.result)
}

test('团队时间线按绑定任务分页回放，交付应用使用真实工作树证据', async () => {
  const fixture = await teamFixture(async (options) => {
    const step = options.prompt.includes('任务：STEP_A') ? 'a' : 'b'

    for (let index = 0; index < 25; index++) {
      options.onEvent?.({
        type: 'tool_start',
        toolUseId: `${step}-${index}`,
        toolName: 'write',
        label: '不会公开工具入参',
        detail: '私人参数',
      })
    }

    if (step === 'b' && !options.sessionId) {
      return {
        answer: '',
        sessionId: randomUUID(),
        humanRequest: {
          kind: 'plan',
          title: '下游方案',
          summary: '审批后继续交付',
        },
      }
    }

    writeFileSync(join(options.cwd, `${step}.txt`), `${step}\n`)
    return { answer: '不随时间线传输的交付正文' }
  })

  try {
    const taskId = await fixture.command(teamPlan(fixture, [[], ['A']]))
    const outside = await fixture.command(teamPlan(fixture, [[]]))

    await fixture.command({ type: 'team.start', taskId, expectedVersion: 1 })
    const started = await fixture.snapshot()

    const children = started.tasks.filter(
      (task) => task.parentTaskId === taskId,
    )

    const source = started.runs.find((run) => run.taskId === children[0]?.id)!

    const downstream = started.runs.find(
      (run) => run.taskId === children[1]?.id,
    )!

    assert.equal(
      (await waitForRun(fixture.kernel, source.id)).status,
      'succeeded',
    )
    const upstream = await acceptTask(fixture, source.taskId)

    assert.equal(
      (await waitForRun(fixture.kernel, downstream.id)).status,
      'waiting_approval',
    )

    const request = (await fixture.snapshot()).humanRequests.find(
      (item) => item.runId === downstream.id,
    )!

    await fixture.command({
      type: 'human.resolve',
      requestId: request.id,
      expectedVersion: request.version,
      expectedDigest: request.digest,
      response: { decision: 'approved' },
    })
    assert.equal(
      (await waitForRun(fixture.kernel, downstream.id)).status,
      'succeeded',
    )

    const beforeRead = await fixture.snapshot()
    let page = await timeline(fixture.kernel, { taskId })
    const events = [...page.events]

    assert.ok(page.nextBefore)
    while (page.nextBefore) {
      page = await timeline(fixture.kernel, { taskId, before: page.nextBefore })
      events.push(...page.events)
    }

    const sequences = events.map((event) => event.sequence)

    assert.deepEqual(
      sequences,
      [...new Set(sequences)].sort((a, b) => b - a),
    )
    assert.ok(
      events.every((event) =>
        [taskId, ...children.map((task) => task.id)].includes(event.taskId),
      ),
    )
    assert.ok(
      events.some(
        (event) => event.kind === 'review' && event.decision === 'accepted',
      ),
    )
    const input = events.find((event) => event.kind === 'inputs_applied')

    assert.equal(
      events.filter((event) => event.kind === 'inputs_applied').length,
      1,
    )
    assert.equal(input?.kind, 'inputs_applied')
    assert.deepEqual(input.deliveryIds, [upstream.id])
    assert.equal(input.runId, downstream.id)
    assert.equal(input.actor.cli, 'codex')
    assert.ok(
      events.some(
        (event) => event.kind === 'activity' && event.label === 'write',
      ),
    )
    assert.doesNotMatch(
      JSON.stringify(events),
      /私人参数|不随时间线传输的交付正文|workDirectory/,
    )
    assert.ok(
      (await timeline(fixture.kernel, { taskId: outside })).events.every(
        (event) => event.kind === 'task_created',
      ),
    )
    assert.deepEqual(await fixture.snapshot(), beforeRead)
    recordPreparationRecovery(fixture.dataDirectory, input.sequence)
    const recovered = (await timeline(fixture.kernel, { taskId })).events[0]
    assert.equal(recovered?.kind, 'run_state')
    assert.equal(recovered.processState, 'uncertain')
  } finally {
    await fixture.cleanup()
  }
})

const recordPreparationRecovery = (
  directory: string,
  sequence: number,
): void => {
  const database = new DatabaseSync(join(directory, 'kernel.sqlite'))
  try {
    const row = database
      .prepare('SELECT data FROM workspace_events WHERE sequence=?')
      .get(sequence)

    const preparing = runSchema.parse(JSON.parse(String(row?.data)))
    // 从本次实际写入的准备快照构造崩溃恢复事件，仅修改该隔离测试库。
    new WorkspaceStore(database, { initialize: false }).event('run.changed', {
      ...preparing,
      version: preparing.version + 1,
      processState: 'uncertain',
      failureCode: 'STATE_UNCERTAIN',
    })
  } finally {
    database.close()
  }
}
