import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { HumanDecision } from '../src/kernel/human-contracts.js'
import { taskStatusCard } from '../src/kernel/feishu-card.js'
import { RequestProblem } from '../src/domain/run-tools.js'
import { readSpecDocuments } from '../src/kernel/spec-documents.js'
import {
  answers,
  appToolFixture,
  callsTool,
  installSpecSkill,
  type AppToolFixture,
  type Step,
} from './helpers/app-tool-fixture.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import { linkDirectory } from './helpers/shared-folder-fixture.js'
import { until } from './helpers/scheduler-fixture.js'

const request = {
  title: '登录改版',
  summary: '支持短信登录',
  specPath: 'docs/spec.md',
  ticketsPath: 'docs/tickets',
}

const writeDocuments = (cwd: string, body = '# 登录改版\n') => {
  mkdirSync(join(cwd, 'docs/tickets'), { recursive: true })
  writeFileSync(join(cwd, 'docs/spec.md'), body)
  writeFileSync(join(cwd, 'docs/tickets/2-ui.md'), '界面\n')
  writeFileSync(join(cwd, 'docs/tickets/10-api.md'), '接口\n')
}

const submits =
  (body?: string): Step =>
  (options) => {
    writeDocuments(options.cwd, body)
    return callsTool('request_spec_approval', request)(options)
  }

const productRole = async (steps: Step[]) => {
  const f = await appToolFixture(steps)
  const skill = await installSpecSkill(f)

  const roleId = await f.saveRole({
    name: '产品经理',
    slug: 'pm',
    skills: [skill],
  })

  return { ...f, roleId, taskId: await f.openTask(roleId) }
}

const pendingRequest = async (f: AppToolFixture) =>
  (await f.snapshot()).humanRequests.find((item) => item.status === 'pending')!

const decide = async (f: AppToolFixture, response: HumanDecision) => {
  const pending = await pendingRequest(f)
  await f.command({
    type: 'human.resolve',
    requestId: pending.id,
    expectedVersion: pending.version,
    expectedDigest: pending.digest,
    response,
  })
}

test('提交方案后等待确认，要求修改回到同一会话，确认后直接完成交付', async () => {
  const f = await productRole([submits(), submits('# 第二版\n')])
  try {
    const runId = await f.start(f.taskId)
    const waiting = await f.settled(runId)
    assert.equal(waiting.status, 'waiting_approval')
    assert.match(f.calls[0]!.prompt, /产品方案交付规则/)
    const first = await pendingRequest(f)
    assert.equal(first.payload.kind, 'spec')
    assert.deepEqual(
      first.payload.kind === 'spec' && {
        spec: first.payload.spec,
        tickets: first.payload.tickets.map((ticket) => ticket.path),
      },
      {
        spec: { path: 'docs/spec.md', content: '# 登录改版\n' },
        tickets: ['docs/tickets/2-ui.md', 'docs/tickets/10-api.md'],
      },
    )

    const card = JSON.stringify(
      taskStatusCard({
        task: await f.task(f.taskId),
        request: first,
        bindingVersion: 1,
      }),
    )

    assert.match(card, /确认方案/)
    assert.match(card, /要求修改/)
    assert.match(card, /docs\/tickets\/10-api\.md/)

    await decide(f, { decision: 'rejected', reason: '补充异常流程' })
    await until(async () => {
      const current = await pendingRequest(f)
      return !!current && current.id !== first.id
    })
    assert.equal(f.calls[1]!.sessionId, 'session-1')
    assert.match(f.calls[1]!.prompt, /要求修改：\n补充异常流程/)

    await decide(f, { decision: 'approved' })
    const run = await f.run(runId)
    assert.equal(run.status, 'succeeded')
    assert.equal((await f.task(f.taskId)).status, 'done')
    assert.equal(f.calls.length, 2)
    const { deliveries, acceptances } = await f.snapshot()
    assert.match(deliveries[0]!.answer, /已由用户确认/)
    assert.match(deliveries[0]!.diff, /第二版/)
    assert.equal(acceptances[0]!.decision, 'accepted')
  } finally {
    await f.cleanup()
  }
})

test('漏交或缺文件时带原因纠正一次，仍不合规才失败', async () => {
  const f = await productRole([
    answers('方案写好了：docs/spec.md'),
    submits(),
    callsTool('request_spec_approval', request),
    callsTool('request_spec_approval', { ...request, ticketsPath: '../外面' }),
  ])

  try {
    await f.settled(await f.start(f.taskId))
    assert.match(f.calls[1]!.prompt, /没有提交给用户确认/)
    assert.ok(await pendingRequest(f))
    await decide(f, { decision: 'approved' })

    const other = await f.openTask(f.roleId)
    const failed = await f.settled(await f.start(other))
    assert.match(f.calls[3]!.prompt, /没有通过核对.*\n.*尚未完整写入/)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.failureCode, 'SPEC_SUBMISSION_INVALID')
  } finally {
    await f.cleanup()
  }
})

test('普通角色和只读角色没有产品方案要求', async () => {
  const f = await productRole([answers('你好'), answers('只读完成')])
  try {
    const plain = await f.settled(
      await f.start(await f.openTask(await f.saveRole())),
    )

    assert.equal(plain.status, 'succeeded')
    assert.deepEqual(plain.appTools, ['schedule_manage'])

    const { skills } = (await f.snapshot()).roles.find(
      (role) => role.id === f.roleId,
    )!

    const reader = await f.saveRole({
      name: '只读产品',
      permission: 'read-only',
      skills,
    })

    const readonly = await f.settled(await f.start(await f.openTask(reader)))
    assert.equal(readonly.status, 'succeeded')
  } finally {
    await f.cleanup()
  }
})

test('团队成员的方案经用户确认后，结论交回主理人', async () => {
  const f = await productRole([
    callsTool(
      'dispatch_task',
      { target: 'pm', objective: '写方案', instruction: '写登录方案' },
      'lead-session',
    ),
    submits(),
    answers('方案已就绪', 'lead-session'),
  ])

  try {
    const lead = await f.saveRole({ name: '主理人', slug: 'lead' })

    const teamId = await f.command({
      type: 'team.save',
      expectedVersion: 0,
      name: '产品组',
      roleIds: [lead, f.roleId],
      coordinatorRoleId: lead,
    })

    const taskId = await f.command({
      type: 'team.createTask',
      projectId: f.projectId,
      teamId,
      expectedTeamVersion: 1,
      title: '登录',
      goal: '做登录',
      acceptanceCriteria: '可以登录',
    })

    const runId = await f.start(taskId)
    await until(async () => !!(await pendingRequest(f)))
    await decide(f, { decision: 'approved' })
    const run = await f.settled(runId)
    assert.equal(run.status, 'succeeded')
    assert.match(f.calls[2]!.prompt, /产品经理 已完成.*\n.*已由用户确认/)
    assert.equal((await f.snapshot()).acceptances.length, 0)
  } finally {
    await f.cleanup()
  }
})

test('只读取工作目录内的真实文件，拒绝链接越界、空文件和单个任务文件', () => {
  const temporary = ownedTempDirectory('linepin-spec-')
  const root = join(temporary.directory, 'work')
  const outside = join(temporary.directory, 'outside')
  mkdirSync(root)
  writeDocuments(root)
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.md'), '外部内容')
  linkDirectory(outside, join(root, 'linked'))
  writeFileSync(join(root, 'empty.md'), '  \n')

  const rejects = (fields: Partial<typeof request>, reason: RegExp) =>
    assert.throws(
      () => readSpecDocuments(root, { ...request, ...fields }),
      (error) =>
        error instanceof RequestProblem &&
        reason.test(error.message) &&
        !error.message.includes(temporary.directory),
    )

  try {
    assert.equal(readSpecDocuments(root, request).tickets.length, 2)
    rejects({ ticketsPath: 'linked' }, /不能是链接/)
    rejects({ specPath: 'linked/secret.md' }, /必须位于当前工作目录内/)
    rejects({ specPath: 'empty.md' }, /文件是空的/)
    rejects({ ticketsPath: 'docs/spec.md' }, /必须是目录/)
    rejects({ specPath: 'missing.md' }, /不存在或无法读取/)
  } finally {
    temporary.remove()
  }
})
