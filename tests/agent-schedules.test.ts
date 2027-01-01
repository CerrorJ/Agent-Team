import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { parseScheduleRequest } from '../src/domain/schedule-request.js'
import {
  answers,
  appToolFixture,
  callsTool,
  type Step,
} from './helpers/app-tool-fixture.js'

const manage = (input: unknown): Step => callsTool('schedule_manage', input)

const weekdays = {
  kind: 'cron',
  expression: '0 9 * * 1-5',
  timezone: 'Asia/Shanghai',
}

const conversation = async (steps: Step[]) => {
  const fixture = await appToolFixture(steps)
  const roleId = await fixture.saveRole({ slug: 'inspector' })
  const taskId = await fixture.openTask(roleId)
  return { ...fixture, roleId, taskId }
}

test('在对话里创建定时任务：结果交回同一会话，计划记住来源对话并沿用当前执行者', async () => {
  const f = await conversation([
    manage({
      action: 'add',
      title: '每日巡检',
      prompt: '检查仓库并汇总',
      rule: weekdays,
    }),
    answers('已创建每日巡检'),
  ])

  try {
    const run = await f.settled(await f.start(f.taskId))
    assert.equal(run.status, 'succeeded')
    assert.equal(run.toolRounds, 1)
    const { schedules } = await f.snapshot()
    assert.equal(schedules.length, 1)
    const [schedule] = schedules
    assert.equal(schedule!.sourceTaskId, f.taskId)
    assert.equal(schedule!.taskId, null)
    assert.deepEqual(schedule!.target, { type: 'role', roleId: f.roleId })
    assert.deepEqual(schedule!.engine, { cli: 'codex' })
    assert.ok(schedule!.nextRunAt)

    assert.match(f.calls[0]!.prompt, /当前时间：\d{4}-\d{2}-\d{2}/)
    assert.ok(f.calls[0]!.stopToolNames?.includes('schedule_manage'))
    assert.equal(f.calls[1]!.sessionId, 'session-1')
    assert.match(f.calls[1]!.prompt, /已创建定时任务/)
    assert.match(f.calls[1]!.prompt, new RegExp(schedule!.id))
  } finally {
    await f.cleanup()
  }
})

test('一次对话里依次查看、修改、暂停、恢复、立即执行、查日志和删除', async () => {
  const id = { current: '' }

  const step =
    (input: () => unknown): Step =>
    (options) =>
      manage(input())(options)

  const f = await conversation([
    manage({ action: 'add', prompt: '巡检', rule: weekdays }),
    async (options) => {
      // 在创建回执交给同一会话时核对 ID，避免轮询与删除步骤竞争。
      id.current = (await f.snapshot()).schedules[0]?.id ?? ''
      assert.ok(id.current)
      assert.ok(options.prompt.includes(id.current))
      return manage({ action: 'list' })(options)
    },
    step(() => ({
      action: 'update',
      id: id.current,
      title: '新名称',
      prompt: '',
      rule: { kind: 'interval', everyMs: 3_600_000 },
    })),
    step(() => ({ action: 'pause', id: id.current })),
    step(() => ({ action: 'resume', id: id.current })),
    step(() => ({ action: 'logs' })),
    step(() => ({ action: 'removeAll', confirm: true })),
    answers('都处理好了'),
  ])

  try {
    const runId = await f.start(f.taskId)
    const run = await f.settled(runId)
    assert.equal(run.status, 'succeeded')
    const prompts = f.calls.map((call) => call.prompt)
    assert.match(prompts[2]!, /当前项目共 1 个定时任务/)
    assert.match(prompts[3]!, /已更新定时任务：\n- 新名称.*每 60 分钟/)
    assert.match(prompts[4]!, /已暂停/)
    assert.match(prompts[5]!, /已恢复/)
    assert.match(prompts[6]!, /还没有运行记录/)
    assert.match(prompts[7]!, /已删除 1 个定时任务：新名称/)
    assert.equal((await f.snapshot()).schedules.length, 0)
  } finally {
    await f.cleanup()
  }
})

test('不合规的请求只把原因交回模型，不写入数据，也不让执行失败', async () => {
  const f = await conversation([
    manage({ action: 'add', prompt: '巡检' }),
    manage({ action: 'add', target: '不存在', prompt: '巡检', rule: weekdays }),
    manage({
      action: 'addMany',
      schedules: [
        { prompt: '有效', rule: weekdays },
        { prompt: '无效', rule: { ...weekdays, expression: '每天九点' } },
      ],
    }),
    manage({ action: 'remove', id: randomUUID() }),
    manage({ action: 'removeAll' }),
    answers('没有创建'),
  ])

  try {
    const run = await f.settled(await f.start(f.taskId))
    assert.equal(run.status, 'succeeded')
    const prompts = f.calls.map((call) => call.prompt)
    assert.match(prompts[1]!, /没有执行：rule/)
    assert.match(prompts[2]!, /没有名为“不存在”的角色或团队.*巡检员/)
    assert.match(prompts[3]!, /没有执行：执行时间的写法无效/)
    assert.match(prompts[4]!, /没有找到定时任务/)
    assert.match(prompts[5]!, /没有执行：confirm/)
    assert.equal((await f.snapshot()).schedules.length, 0)
  } finally {
    await f.cleanup()
  }
})

test('可以指定其他角色；没有默认 CLI 的角色跟随当前对话的 CLI', async () => {
  const f = await conversation([
    manage({
      action: 'addMany',
      schedules: [
        { target: 'writer', prompt: '写周报', rule: weekdays },
        { target: '审查员', prompt: '审查', rule: weekdays },
      ],
    }),
    answers('已创建'),
  ])

  try {
    const writer = await f.saveRole({ name: '写手', slug: 'writer' })
    const { cli: _cli, ...unbound } = { cli: undefined, name: '审查员' }

    const reviewer = await f.command({
      type: 'role.save',
      expectedVersion: 0,
      responsibility: '审查',
      model: '',
      permission: 'read-only',
      ...unbound,
    })

    await f.settled(await f.start(f.taskId))
    const { schedules } = await f.snapshot()
    assert.deepEqual(
      schedules.map(({ target, engine }) => ({ target, engine })),
      [
        { target: { type: 'role', roleId: writer }, engine: undefined },
        {
          target: { type: 'role', roleId: reviewer },
          engine: { cli: 'codex' },
        },
      ],
    )
  } finally {
    await f.cleanup()
  }
})

test('反复提交而不收束的执行到上限后停止，不会无限占用', async () => {
  const f = await conversation(
    Array.from({ length: 30 }, () => manage({ action: 'list' })),
  )

  try {
    const run = await f.settled(await f.start(f.taskId))
    assert.equal(run.status, 'failed')
    assert.equal(run.failureCode, 'TOOL_ROUND_LIMIT')
    assert.equal(f.calls.length, 21)
  } finally {
    await f.cleanup()
  }
})

test('一次性时间允许带时区偏移并换成 UTC；空字符串按未填写处理', () => {
  const parsed = parseScheduleRequest({
    action: 'add',
    id: '',
    prompt: '提醒',
    rule: { kind: 'once', runAt: '2027-01-05T09:00:00+08:00' },
  })

  assert.deepEqual(parsed, {
    request: {
      action: 'add',
      prompt: '提醒',
      rule: { kind: 'once', runAt: '2027-01-05T01:00:00.000Z' },
    },
  })
})
