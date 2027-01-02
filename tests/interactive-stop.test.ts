import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { LiveInputState, LiveSession } from '../src/cli/interactive.js'
import {
  runInteractive,
  type InteractiveLimits,
} from '../src/cli/interactive-runner.js'
import { terminateCli } from '../src/cli/process-stop.js'
import type { RunCliOptions } from '../src/cli/runner.js'
import { executeWithLiveInput } from '../src/cli/interactive-execution.js'
import { fakeAppServer, type ServerScript } from './helpers/fake-app-server.js'
import { withDirectory } from './helpers/fake-codex.js'
import { until } from './helpers/scheduler-fixture.js'

const working: ServerScript = { 'turn/start': [{ started: true }] }

/** 启动一段执行并等到可以插话；收尾由各用例决定。 */
const live = async (
  cwd: string,
  script: ServerScript,
  options: Partial<RunCliOptions> = {},
  limits: Partial<InteractiveLimits> = {},
) => {
  const server = fakeAppServer(cwd, script)
  const controller = new AbortController()
  const states: LiveInputState[] = []
  let ready: (session: LiveSession) => void = () => {}

  const session = new Promise<LiveSession>((resolve) => (ready = resolve))

  const result = runInteractive(
    {
      adapter: server.adapter,
      cwd,
      prompt: '开始',
      signal: controller.signal,
      env: { OPENAI_BASE_URL: `https://fixture.invalid/${cwd}` },
      onLiveInput: (state) => {
        states.push(state)
        if (typeof state !== 'string') ready(state)
      },
      ...options,
    },
    server.adapter.interactivePlan!()!,
    limits,
  )

  // 就绪之前就已结束时直接报告原因，不再等待一个不会到来的会话。
  const opened = await Promise.race([session, result.then(() => session)])
  return { server, controller, states, session: opened, result }
}

const gone = (pid: number) => assert.throws(() => process.kill(pid, 0), /ESRCH/)

test('停止：先请求中断，仍以终止端口确认进程树结束，之后才报告取消', async () => {
  await withDirectory(async (cwd) => {
    const order: string[] = []

    const run = await live(cwd, working, {
      stopProcess: async (child) => {
        order.push(
          run.server.calls('turn/interrupt').length ? '中断后终止' : '直接终止',
        )
        return terminateCli(child)
      },
    })

    run.controller.abort()
    await assert.rejects(run.result, /执行已取消/)
    assert.deepEqual(order, ['中断后终止'])
    assert.deepEqual(run.server.calls('turn/interrupt')[0]!.params, {
      threadId: 'thread-1',
      turnId: 'turn-1',
    })
    assert.equal(run.states.at(-1), 'waiting')
    gone(run.server.starts()[0]!.started!)
  })
})

test('停止：中断没有回应时到上限即终止；只答复收到请求不算停下', async () => {
  for (const reply of [[], [{ reply: {} }]])
    await withDirectory(async (cwd) => {
      const run = await live(
        cwd,
        { ...working, 'turn/interrupt': reply },
        {},
        { interruptMs: 300 },
      )

      const startedAt = Date.now()
      run.controller.abort()
      await assert.rejects(run.result, /执行已取消/)
      assert.ok(Date.now() - startedAt >= 290)
      gone(run.server.starts()[0]!.started!)
    })
})

test('停止没有得到确认时报告状态未知，不当作已停止', async () => {
  await withDirectory(async (cwd) => {
    const run = await live(cwd, working, {
      stopProcess: async (child) => {
        child.kill()
        return false
      },
    })

    run.controller.abort()
    await assert.rejects(run.result, /^Error: STATE_UNCERTAIN$/)
  })
})

test('停止与正常结束同时发生：不重复终止，也不留下进程', async () => {
  await withDirectory(async (cwd) => {
    const run = await live(cwd, {
      ...working,
      'turn/interrupt': [
        { answer: ['a', '刚好完成'] },
        { end: 'completed' },
        { refuse: 'no active turn to interrupt' },
      ],
    })

    run.controller.abort()
    await assert.rejects(run.result, /执行已取消/)
    gone(run.server.starts()[0]!.started!)
  })
})

test('超时同样先中断再终止；完成后不肯退出的进程到上限即终止，结果保留', async () => {
  await withDirectory(async (cwd) => {
    // 总时限从启动算起，须给慢机器留出启动时间，否则还没开始工作就已超时。
    const run = await live(cwd, working, { timeoutMs: 3_000 })
    await assert.rejects(run.result, /执行超时/)
    assert.equal(run.server.calls('turn/interrupt').length, 1)
  })
  await withDirectory(async (cwd) => {
    const run = await live(
      cwd,
      {
        'turn/start': [
          { started: true },
          { wait: 50 },
          { answer: ['a', '完成'] },
          { end: 'completed' },
        ],
        end: [{ wait: 60_000 }],
      },
      {},
      { exitMs: 200 },
    )

    assert.equal((await run.result).answer, '完成')
    gone(run.server.starts()[0]!.started!)
  })
})

test('开始之前取消：直接终止，不发中断，也不改用 exec', async () => {
  await withDirectory(async (cwd) => {
    const server = fakeAppServer(cwd, { 'thread/start': [] })
    const controller = new AbortController()

    const result = executeWithLiveInput({
      adapter: server.adapter,
      cwd,
      prompt: '开始',
      signal: controller.signal,
    })

    // 会话请求没有应答，此时确定已启动而尚未开始工作。
    const cancelled = assert.rejects(result, /执行已取消/)
    await until(() => server.calls('thread/start').length === 1)
    controller.abort()
    await cancelled
    assert.equal(server.calls('turn/interrupt').length, 0)
    assert.equal(server.execUsed(), false)
    gone(server.starts()[0]!.started!)
  })
})

test('插话：带当前 turn 与消息标识，按顺序送入，回显后才算送达', async () => {
  await withDirectory(async (cwd) => {
    let steps = 0

    const run = await live(cwd, {
      ...working,
      'turn/steer': [{ reply: {} }, { wait: 100 }, { echo: true }],
    })

    const sent = ['一', '二'].map((text) =>
      run.session.send({ id: `id-${text}`, text }).then((outcome) => {
        steps += 1
        return outcome
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(steps, 0)
    assert.deepEqual(await Promise.all(sent), ['delivered', 'delivered'])
    assert.deepEqual(
      run.server.calls('turn/steer').map((entry) => entry.params),
      ['一', '二'].map((text) => ({
        threadId: 'thread-1',
        expectedTurnId: 'turn-1',
        clientUserMessageId: `id-${text}`,
        input: [{ type: 'text', text }],
      })),
    )
    run.controller.abort()
    await assert.rejects(run.result)
    assert.equal(await run.session.send({ id: 'x', text: 'x' }), 'rejected')
    assert.equal(run.server.calls('turn/steer').length, 2)
  })
})

test('插话没有得到回显时，按 turn 的结局区分确定未送达与不确定', async () => {
  const cases = [
    // turn 刚好结束：Codex 明确拒绝。
    [[{ refuse: 'no active turn to steer' }], 'rejected'],
    [[{ end: 'completed' }, { refuse: 'no active turn' }], 'rejected'],
    // 受理后被中断，消息不会进入会话。
    [[{ reply: {} }, { end: 'interrupted' }], 'rejected'],
    [[{ reply: {} }, { end: 'completed' }], 'unknown'],
    [[{ together: [{ reply: {} }, { end: 'completed' }] }], 'unknown'],
    [[{ together: [{ end: 'completed' }, { refuse: 'late' }] }], 'rejected'],
    [[{ exit: 0 }], 'unknown'],
    [[{ reply: {} }, { exit: 1 }], 'unknown'],
  ] as const

  await Promise.all(
    cases.map(([steps, expected]) =>
      withDirectory(async (cwd) => {
        const run = await live(cwd, { ...working, 'turn/steer': [...steps] })
        const outcome = await run.session.send({ id: 'm', text: '补充' })
        assert.equal(outcome, expected, JSON.stringify(steps))
        run.controller.abort()
        await assert.rejects(run.result)
      }),
    ),
  )
})

test('插话后出现多个回答时，以最后一个作为结果', async () => {
  await withDirectory(async (cwd) => {
    const run = await live(cwd, {
      'turn/start': [{ started: true }, { answer: ['a', '先前的回答'] }],
      'turn/steer': [
        { reply: {} },
        { echo: true },
        { answer: ['b', '按补充修改后的回答'] },
        { end: 'completed' },
      ],
    })

    assert.equal(await run.session.send({ id: 'm', text: '改' }), 'delivered')
    assert.equal((await run.result).answer, '按补充修改后的回答')
  })
})

test(
  '受控后台作业与前台同组停止，不影响其他会话',
  { skip: process.platform === 'win32' },
  async () => {
    await withDirectory(async (cwd) => {
      await withDirectory(async (other) => {
        const peer = await live(other, working)
        try {
          const run = await live(cwd, {
            'turn/start': [{ background: true }, { started: true }],
          })

          try {
            const worker = run.server
              .received()
              .find((entry) => entry.background)?.background

            assert.ok(worker)
            process.kill(worker, 0)
            assert.equal(
              await run.session.send({ id: 'front', text: '继续前台处理' }),
              'delivered',
            )
            run.controller.abort()
            await assert.rejects(run.result, /执行已取消/)
            gone(run.server.starts()[0]!.started!)
            gone(worker)
            process.kill(peer.server.starts()[0]!.started!, 0)
          } finally {
            run.controller.abort()
            await run.result.catch(() => {})
          }
        } finally {
          peer.controller.abort()
          await peer.result.catch(() => {})
        }
      })
    })
  },
)
