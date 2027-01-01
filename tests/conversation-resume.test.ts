import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { RunCliOptions } from '../src/cli/runner.js'
import type { CliRunResult } from '../src/cli/types.js'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { enableTestRole } from './helpers/team-fixture.js'
import { startTask } from './helpers/scheduler-fixture.js'

type Step = (options: RunCliOptions) => CliRunResult | Promise<CliRunResult>

/** 每次执行按顺序取一步，记录实际传给 CLI 的目录、会话与提示。 */
const conversationFixture = async (steps: Step[]) => {
  const calls: RunCliOptions[] = []

  const fixture = await localKernelFixture(async (options) => {
    calls.push(options)
    return steps[calls.length - 1]!(options)
  })

  const roleId = await enableTestRole(fixture, '对话角色')

  const firstRun = await startTask(fixture, {
    projectId: fixture.projectId,
    roleId,
  })

  const first = await waitForRun(fixture.kernel, firstRun)

  const task = async () =>
    (await fixture.snapshot()).tasks.find((item) => item.id === first.taskId)!

  const review = async (decision: 'accepted' | 'returned', reason: string) => {
    const state = await fixture.snapshot()
    await fixture.command({
      type: 'delivery.accept',
      deliveryId: state.deliveries.find(
        (item) =>
          item.runId ===
          state.runs.filter((run) => run.taskId === first.taskId).at(-1)!.id,
      )!.id,
      expectedTaskVersion: (await task()).version,
      decision,
      reason,
    })
  }

  const next = async () =>
    waitForRun(
      fixture.kernel,
      await fixture.command({
        type: 'run.start',
        taskId: first.taskId,
        expectedVersion: (await task()).version,
      }),
    )

  return { ...fixture, calls, first, task, review, next, roleId }
}

const writes =
  (file: string, sessionId = 'session-1'): Step =>
  ({ cwd }) => {
    writeFileSync(join(cwd, file), `${file}\n`)
    return { answer: `已写入 ${file}`, sessionId }
  }

const repository = (directory: string) => join(directory, 'repository')

test('要求修改在原目录、原分支和原 CLI 会话里继续，只发送新的意见', async () => {
  const f = await conversationFixture([writes('a.txt'), writes('b.txt')])
  try {
    await f.review('returned', '还缺 b.txt')
    const second = await f.next()

    assert.equal(second.status, 'succeeded')
    assert.equal(f.calls[1]!.sessionId, 'session-1')
    assert.equal(f.calls[1]!.cwd, f.first.workDirectory)
    assert.equal(second.executionBranch, f.first.executionBranch)
    assert.equal(second.baselineCommit, f.first.baselineCommit)
    assert.deepEqual(second.resume, {
      sourceRunId: f.first.id,
      workspaceRunId: f.first.id,
      sessionId: 'session-1',
    })
    assert.match(f.calls[1]!.prompt, /还缺 b\.txt/)
    assert.match(f.calls[1]!.prompt, /此前的审批、确认和人工答复仅属于原 Run/)
    assert.doesNotMatch(f.calls[1]!.prompt, /等待受控释放|不是此前 Run 的续接/)

    const delivery = (await f.snapshot()).deliveries.find(
      (item) => item.runId === second.id,
    )!

    assert.match(delivery.diff, /a\.txt/)
    assert.match(delivery.diff, /b\.txt/)
  } finally {
    await f.cleanup()
  }
})

test('已完成的对话可以继续发消息，主工作区有未提交改动也不影响', async () => {
  const f = await conversationFixture([writes('a.txt'), writes('b.txt')])
  try {
    await f.review('accepted', '')
    assert.equal((await f.task()).status, 'done')
    writeFileSync(join(repository(f.directory), 'user.txt'), '用户自己的改动')

    await f.command({
      type: 'task.updateRunInput',
      taskId: f.first.taskId,
      expectedVersion: (await f.task()).version,
      supplement: { id: randomUUID(), text: '再加一个 b.txt' },
    })
    assert.equal((await f.task()).status, 'ready')
    const second = await f.next()

    assert.equal(second.status, 'succeeded')
    assert.equal(f.calls[1]!.cwd, f.first.workDirectory)
    assert.match(f.calls[1]!.prompt, /再加一个 b\.txt/)
    assert.equal(
      readFileSync(join(repository(f.directory), 'user.txt'), 'utf8'),
      '用户自己的改动',
    )
  } finally {
    await f.cleanup()
  }
})

test('仅改模型不会重开已完成的对话', async () => {
  const f = await conversationFixture([writes('a.txt')])
  try {
    await f.review('accepted', '')
    await assert.rejects(
      f.command({
        type: 'task.updateRunInput',
        taskId: f.first.taskId,
        expectedVersion: (await f.task()).version,
        model: null,
      }),
      /TASK_INPUT_CLOSED/,
    )
  } finally {
    await f.cleanup()
  }
})

test('会话打不开时，下一次保留目录并改开新会话；目录被清理则从基线重来', async () => {
  const f = await conversationFixture([
    writes('a.txt', 'broken'),
    () => {
      throw new Error('No conversation found')
    },
    writes('b.txt', 'fresh'),
    writes('c.txt', 'restarted'),
  ])

  try {
    await f.review('returned', '继续')
    const failed = await f.next()
    assert.equal(failed.status, 'failed')
    assert.equal(f.calls[1]!.sessionId, 'broken')

    const recovered = await f.next()
    assert.equal(recovered.resume?.sessionId, null)
    assert.equal(recovered.resume?.workspaceRunId, f.first.id)
    assert.equal(f.calls[2]!.sessionId, undefined)
    assert.equal(f.calls[2]!.cwd, f.first.workDirectory)
    // 没有会话历史，必须重新给出完整任务，并说明目录里已有改动。
    assert.match(f.calls[2]!.prompt, /等待受控释放/)
    assert.match(f.calls[2]!.prompt, /保留了此前的改动/)

    await f.review('returned', '目录没了')
    rmSync(f.first.workDirectory, { recursive: true, force: true })
    execFileSync('git', ['worktree', 'prune'], {
      cwd: repository(f.directory),
    })
    const restarted = await f.next()
    assert.equal(restarted.status, 'succeeded')
    assert.equal(restarted.resume, undefined)
    assert.notEqual(restarted.workDirectory, f.first.workDirectory)
    assert.equal(existsSync(join(restarted.workDirectory, 'a.txt')), false)
  } finally {
    await f.cleanup()
  }
})

test('待验收时直接发消息即可继续；执行期间的消息留给下一次，不停在待验收', async () => {
  let release = () => {}

  const held = new Promise<void>((resolve) => {
    release = resolve
  })

  const f = await conversationFixture([
    writes('a.txt'),
    async (options) => {
      await held
      return writes('b.txt')(options)
    },
    writes('c.txt'),
  ])

  const send = async (text: string) =>
    f.command({
      type: 'task.updateRunInput',
      taskId: f.first.taskId,
      expectedVersion: (await f.task()).version,
      supplement: { id: randomUUID(), text },
    })

  try {
    assert.equal((await f.task()).status, 'in_review')
    await send('再加 b.txt')
    assert.equal((await f.task()).status, 'ready')

    const second = await f.command({
      type: 'run.start',
      taskId: f.first.taskId,
      expectedVersion: (await f.task()).version,
    })

    await send('再加 c.txt')
    release()
    await waitForRun(f.kernel, second)
    assert.equal((await f.task()).status, 'ready')
    assert.equal((await f.next()).status, 'succeeded')
    assert.match(f.calls[2]!.prompt, /再加 c\.txt/)
    assert.equal((await f.task()).status, 'in_review')
  } finally {
    release()
    await f.cleanup()
  }
})

test('同一对话 Codex → Claude → Codex 交接新会话、目录、历史和约束', async () => {
  const f = await conversationFixture([
    writes('a.txt'),
    writes('b.txt', 'claude-session'),
    writes('c.txt', 'codex-new'),
    writes('d.txt'),
  ])

  const change = async (cli: 'codex' | 'claude', text: string) => {
    const task = await f.task()
    await f.command({
      type: 'task.updateRunInput',
      taskId: task.id,
      expectedVersion: task.version,
      cli,
      supplement: { id: randomUUID(), text },
    })
    return f.next()
  }

  try {
    await f.review('accepted', '')
    const b = await change('claude', '不能引入依赖，补 b')
    const c = await change('codex', '补 c')
    const d = await change('codex', '继续')
    assert.deepEqual(
      [b, c, d].map((r) => r.roleSnapshot.cli),
      ['claude', 'codex', 'codex'],
    )
    assert.equal(new Set(f.calls.map((o) => o.cwd)).size, 1)
    assert.equal(b.executionBranch, c.executionBranch)
    assert.deepEqual(
      f.calls.map((o) => o.sessionId),
      [undefined, undefined, undefined, 'codex-new'],
    )
    assert.match(f.calls[1]!.prompt, /已写入 a.txt/)
    assert.match(f.calls[2]!.prompt, /已写入 b.txt/)
    assert.match(f.calls[2]!.prompt, /不能引入依赖/)
    assert.doesNotMatch(f.calls[3]!.prompt, /跨 CLI 交接/)
    assert.equal((await f.snapshot()).acceptances.length, 1)
    assert.equal(
      readFileSync(join(c.workDirectory, 'a.txt'), 'utf8'),
      'a.txt\n',
    )
  } finally {
    await f.cleanup()
  }
})

test('长交接历史可按需读取，退出后移除；原目录丢失不另开目录', async () => {
  let file = ''

  const f = await conversationFixture([
    () => ({
      answer: '早期记录' + 'x'.repeat(35000) + '近期记录',
      sessionId: 'a',
    }),
    ({ prompt }) => {
      file = prompt.match(/历史文件：([^\n]+)/)?.[1] ?? ''
      assert.match(readFileSync(file, 'utf8'), /早期记录/)
      return { answer: 'done', sessionId: 'b' }
    },
  ])

  const send = async (cli: 'claude' | 'codex') =>
    f.command({
      type: 'task.updateRunInput',
      taskId: f.first.taskId,
      expectedVersion: (await f.task()).version,
      cli,
      supplement: { id: randomUUID(), text: '接手' },
    })

  try {
    await send('claude')
    assert.equal((await f.next()).status, 'succeeded')
    assert.ok(file && !existsSync(file))
    assert.match(f.calls[1]!.prompt, /近期记录/)
    rmSync(f.first.workDirectory, { recursive: true, force: true })
    await assert.rejects(send('codex'), /HANDOFF_WORKSPACE_MISSING/)
  } finally {
    await f.cleanup()
  }
})

test('长交接历史在人工回答后的同 Run 续接和下一轮同 CLI 可重新读取', async () => {
  let oldFile = ''

  const readHistory = (prompt: string) => {
    const path = prompt.match(/(?:历史文件|临时路径)：([^\n]+)/)?.[1] ?? ''
    assert.ok(path)
    assert.match(readFileSync(path, 'utf8'), /最早的私有测试标记/)
    assert.notEqual(path, oldFile)
    if (oldFile) assert.ok(!existsSync(oldFile))
    oldFile = path
  }

  const f = await conversationFixture([
    () => ({
      answer: '最早的私有测试标记' + 'x'.repeat(35000),
      sessionId: 'codex-initial',
    }),
    ({ prompt }) => {
      readHistory(prompt)
      return {
        answer: '',
        sessionId: 'claude-continued',
        toolCalls: [
          {
            toolUseId: 'test-clarification',
            toolName: 'request_clarification',
            input: {
              questions: [
                {
                  id: 'format',
                  prompt: '格式？',
                  options: [
                    { id: 'a', label: 'A' },
                    { id: 'b', label: 'B' },
                  ],
                },
              ],
            },
          },
        ],
      }
    },
    ({ prompt, sessionId }) => {
      assert.equal(sessionId, 'claude-continued')
      assert.match(prompt, /选择 A/)
      readHistory(prompt)
      return { answer: '已查阅', sessionId }
    },
    ({ prompt, sessionId }) => {
      assert.equal(sessionId, 'claude-continued')
      assert.match(prompt, /继续检查/)
      readHistory(prompt)
      return { answer: '已复查', sessionId }
    },
  ])

  try {
    await f.command({
      type: 'task.updateRunInput',
      taskId: f.first.taskId,
      expectedVersion: (await f.task()).version,
      cli: 'claude',
      supplement: { id: randomUUID(), text: '接手并核对历史' },
    })
    const waiting = await f.next()
    assert.equal(waiting.status, 'waiting_input')
    const request = (await f.snapshot()).humanRequests[0]!
    await f.command({
      type: 'human.resolve',
      requestId: request.id,
      expectedVersion: request.version,
      expectedDigest: request.digest,
      response: {
        decision: 'answered',
        answers: [{ questionId: 'format', answer: '选择 A' }],
      },
    })
    assert.equal((await waitForRun(f.kernel, waiting.id)).status, 'succeeded')
    assert.ok(!existsSync(oldFile))
    await f.command({
      type: 'task.updateRunInput',
      taskId: f.first.taskId,
      expectedVersion: (await f.task()).version,
      supplement: { id: randomUUID(), text: '继续检查' },
    })
    assert.equal((await f.next()).status, 'succeeded')
    assert.ok(!existsSync(oldFile))
  } finally {
    await f.cleanup()
  }
})
