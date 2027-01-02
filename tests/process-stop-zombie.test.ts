import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClaudeAdapter } from '../src/cli/claude-adapter.js'
import { CodexAdapter } from '../src/cli/codex-adapter.js'
import { executeWithLiveInput } from '../src/cli/interactive-execution.js'
import { terminateCli } from '../src/cli/process-stop.js'
import type { CliAdapter, CliEvent } from '../src/cli/types.js'

// Windows 用 taskkill 判定，没有进程组和僵尸进程。
const skip = process.platform === 'win32'

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 同步等待，不让事件循环回收子进程，使它停在已退出、未回收的状态。 */
const holdUntilZombie = (pid: number): void => {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)])
    if (state.toString().trim().startsWith('Z')) return
  }
  // 留着不退出的子进程会使整个测试文件挂住。
  process.kill(-pid, 'SIGKILL')
  assert.fail('子进程没有进入未回收状态')
}

const session = '01900000-0000-7000-8000-000000000001'

// 只读的 Codex 角色不使用双向执行，这里用可写权限。
const engines: {
  base: CliAdapter
  oneShot: string
  events: object[]
}[] = [
  {
    base: new CodexAdapter({ permission: 'workspace-write' }),
    oneShot: 'exec',
    events: [
      { type: 'thread.started', thread_id: session },
      {
        type: 'item.completed',
        item: { id: 'a', type: 'agent_message', text: 'OK' },
      },
      { type: 'turn.completed' },
    ],
  },
  {
    base: new ClaudeAdapter({ permission: 'workspace-write' }),
    oneShot: '--output-format',
    events: [
      { type: 'system', subtype: 'init', session_id: session },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'OK',
        session_id: session,
      },
    ],
  },
]

/** 双向执行启动即退出，只有一次性执行正常输出。 */
const fakeCli = (oneShot: string, events: object[]): string =>
  [
    '#!/bin/sh',
    `case "$*" in *--input-format*) exit 1 ;; *${oneShot}*) ;; *) exit 1 ;; esac`,
    'cat > /dev/null',
    ...events.map((event) => `printf '%s\\n' '${JSON.stringify(event)}'`),
    '',
  ].join('\n')

for (const { base, oneShot, events } of engines)
  test(
    `${base.id} 启动即退出且尚未回收时，仍退回一次性执行`,
    { skip, timeout: 20_000 },
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'weftpilot-zombie-'))
      const command = join(cwd, base.id)
      writeFileSync(command, fakeCli(oneShot, events), { mode: 0o755 })
      const reported: CliEvent[] = []
      let starts = 0
      try {
        const result = await executeWithLiveInput({
          adapter: Object.create(base, {
            command: { value: command },
          }) as CliAdapter,
          cwd,
          prompt: 'fixture',
          timeoutMs: 15_000,
          onProcessStart: (pid) => {
            if (++starts === 1) holdUntilZombie(pid)
          },
          onEvent: (event) => reported.push(event),
        })

        assert.equal(result.answer, 'OK')
        assert.equal(starts, 2)
        assert.equal(
          reported.filter((event) => event.type === 'fallback').length,
          1,
        )
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    },
  )

test(
  '进程组只剩未回收的进程时，等到回收后确认已结束',
  { skip, timeout: 10_000 },
  async () => {
    const child = spawn('/bin/sh', ['-c', 'exit 1'], {
      detached: true,
      stdio: 'ignore',
    })

    holdUntilZombie(child.pid!)
    assert.equal(await terminateCli(child), true)
    assert.throws(() => process.kill(-child.pid!, 0), /ESRCH/)
  },
)

/** 根进程先退出，同组的后代忽略 SIGTERM 继续运行。 */
const orphanedGroup = async () => {
  const worker = `process.on('SIGTERM',()=>{});process.stdout.write(String(process.pid));setInterval(()=>{},1000)`

  const script = `const cp=require('node:child_process');
    const worker=cp.spawn(process.execPath,['-e',${JSON.stringify(worker)}],{stdio:['ignore','pipe','ignore']});
    worker.stdout.once('data',(pid)=>process.stdout.write(pid,()=>process.exit(1)))`

  const child = spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })

  const [pid] = (await once(child.stdout, 'data')) as [Buffer]
  return { child, descendant: Number(pid.toString()) }
}

test(
  '根进程未回收而同组后代仍存活时，后代结束后才确认',
  { skip, timeout: 15_000 },
  async () => {
    const { child, descendant } = await orphanedGroup()
    if (child.exitCode === null) holdUntilZombie(child.pid!)
    assert.equal(alive(descendant), true)
    assert.equal(await terminateCli(child), true)
    assert.equal(alive(descendant), false)
  },
)

test(
  '后代仍存活而进程组一直返回 EPERM 时，在限时内保持未确认',
  { skip, timeout: 15_000 },
  async (context) => {
    const { child, descendant } = await orphanedGroup()
    const kill = process.kill.bind(process)

    // 无权发送信号的存活进程与未回收的进程返回同一个错误码，普通用户只能模拟前者。
    const denied = context.mock.method(
      process,
      'kill',
      (pid: number, signal?: NodeJS.Signals | 0) => {
        if (pid !== -child.pid!) return kill(pid, signal)
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
      },
    )

    try {
      assert.equal(await terminateCli(child), false)
      assert.equal(alive(descendant), true)
    } finally {
      denied.mock.restore()
      kill(-child.pid!, 'SIGKILL')
    }
  },
)
