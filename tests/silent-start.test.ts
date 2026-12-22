import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createKernel } from '../src/kernel/kernel.js'
import { handshakeSchema } from '../src/kernel/protocol.js'
import { parseStartOptions } from '../src/kernel/start-options.js'
import { readSnapshot } from './helpers/local-kernel-fixture.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import { workspaceFixture } from './helpers/run-fixture.js'
import {
  ask,
  controlledFeishu,
  quietPeriod,
  until,
} from './helpers/restore-fixture.js'

test('启动参数只识别 --silent，未知参数直接失败而不是普通启动', () => {
  assert.deepEqual(parseStartOptions(['/data']), {
    dataDirectory: '/data',
    silent: false,
  })
  assert.deepEqual(parseStartOptions(['/data', '--silent']), {
    dataDirectory: '/data',
    silent: true,
  })
  assert.throws(() => parseStartOptions([]))
  assert.throws(() => parseStartOptions(['/data', '--slient']))
})

test('静默内核可核验与读取，不派发排队执行、不受理写入与外联；退出不取消排队，激活后才恢复', async () => {
  const temporary = ownedTempDirectory('weftpilot-silent-')
  const dataDirectory = join(temporary.directory, 'data')
  mkdirSync(dataDirectory)
  const { database, run } = workspaceFixture()
  database.prepare('VACUUM INTO ?').run(join(dataDirectory, 'kernel.sqlite'))
  database.close()
  const feishu = controlledFeishu()

  const open = (silent: boolean) =>
    createKernel({
      ...feishu.options,
      dataDirectory,
      silent,
      sourceCommit: 'a'.repeat(40),
      execute: async () => ({ answer: 'unused' }),
    })

  let kernel = open(true)

  const status = async () =>
    (await readSnapshot(kernel)).runs.find((item) => item.id === run.id)?.status

  try {
    const handshake = handshakeSchema.parse(
      await ask(kernel, { method: 'kernel.handshake' }),
    )

    assert.equal(handshake.activation, 'silent')
    await quietPeriod()
    assert.equal(await status(), 'queued')

    const refused = [
      () =>
        ask(kernel, {
          method: 'workspace.command',
          key: randomUUID(),
          command: { type: 'run.stop', runId: run.id, expectedVersion: 1 },
        }),
      () => ask(kernel, { method: 'feishu.connect' }),
      () =>
        ask(kernel, {
          method: 'feishu.role.connect',
          roleId: run.roleSnapshot.id,
          expectedRoleVersion: 1,
        }),
      () =>
        ask(kernel, {
          method: 'feishu.project',
          input: { action: 'status', projectId: run.projectId },
        }),
      () => ask(kernel, { method: 'feishu.pair.start', name: '静默' }),
      () =>
        ask(kernel, {
          method: 'feishu.restore',
          input: {
            action: 'confirm',
            restoreId: randomUUID(),
            targets: [{ kind: 'workspace' }],
          },
        }),
      () =>
        ask(kernel, {
          method: 'workspace.backup',
          backupId: randomUUID(),
          targetDirectory: join(temporary.directory, 'backup'),
        }),
    ]

    for (const request of refused)
      await assert.rejects(request, /KERNEL_SILENT/)
    await kernel.shutdown()
    kernel = open(true)
    assert.equal(await status(), 'queued')
    for (let attempt = 0; attempt < 2; attempt++)
      assert.deepEqual(await ask(kernel, { method: 'kernel.activate' }), {
        activation: 'active',
      })
    assert.equal(kernel.handshake.activation, 'active')
    await until(async () => (await status()) !== 'queued')
    assert.deepEqual(feishu.calls, [])
  } finally {
    await kernel.shutdown()
    temporary.remove()
  }
})
