import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'

/** 用只存在于测试目录的同名文件模拟“本机装了 CLI”；发现逻辑只检查文件，不会执行它。 */
const withFakeCli = async <T>(
  cli: 'codex' | 'claude',
  keepSystemPath: boolean,
  action: () => Promise<T>,
): Promise<T> => {
  const temporary = ownedTempDirectory('linepin-fake-cli-')
  const bin = join(temporary.directory, 'bin')
  mkdirSync(bin)
  const name = process.platform === 'win32' ? `${cli}.exe` : cli
  writeFileSync(join(bin, name), 'discovery only', { mode: 0o755 })
  const original = process.env.PATH
  process.env.PATH = keepSystemPath
    ? `${bin}${delimiter}${original ?? ''}`
    : bin
  try {
    return await action()
  } finally {
    process.env.PATH = original
    temporary.remove()
  }
}

test('内置执行者：按 CLI 幂等创建、无需试运行即可执行，配置与启停固定，可复制为普通角色', async () => {
  const fixture = await localKernelFixture(async () => ({ answer: '完成' }))
  try {
    const first = await withFakeCli('codex', true, () =>
      fixture.command({ type: 'role.ensureBuiltin', cli: 'codex' }),
    )

    const again = await fixture.command({
      type: 'role.ensureBuiltin',
      cli: 'codex',
    })

    assert.equal(again, first)

    let state = await fixture.snapshot()
    const builtins = state.roles.filter((role) => role.builtin === 'codex')
    assert.equal(builtins.length, 1)
    assert.equal(builtins[0]?.name, 'Codex')
    assert.equal(builtins[0]?.permission, 'workspace-write')
    const readiness = state.roleReadiness.find((item) => item.roleId === first)
    assert.equal(readiness?.state, 'ready')
    assert.equal(readiness?.enabled, true)

    const role = builtins[0]!

    const fixed = [
      {
        type: 'role.save' as const,
        id: first,
        expectedVersion: 1,
        name: '改名',
        responsibility: '改职责',
        cli: 'codex' as const,
        model: '',
        permission: 'read-only' as const,
      },
      {
        type: 'role.trial' as const,
        roleId: first,
        expectedRoleVersion: 1,
        projectId: fixture.projectId,
      },
      {
        type: 'role.setEnabled' as const,
        roleId: first,
        expectedRoleVersion: 1,
        expectedReadinessVersion: 0,
        enabled: false,
      },
    ]

    for (const command of fixed)
      await assert.rejects(() => fixture.command(command), /BUILTIN_ROLE_FIXED/)

    const copyId = await fixture.command({
      type: 'role.copy',
      sourceRoleId: first,
      expectedSourceVersion: role.version,
      name: '我的 Codex',
      slug: 'my-codex',
    })

    state = await fixture.snapshot()
    assert.equal(
      state.roles.find((item) => item.id === copyId)?.builtin,
      undefined,
    )
    assert.equal(
      state.roleReadiness.find((item) => item.roleId === copyId)?.state,
      'draft',
    )

    const taskId = await fixture.command({
      type: 'task.create',
      projectId: fixture.projectId,
      roleId: first,
      title: '内置执行',
      goal: '直接执行',
      acceptanceCriteria: '有回答',
    })

    const runId = await fixture.command({
      type: 'run.start',
      taskId,
      expectedVersion: 1,
    })

    const run = await waitForRun(fixture.kernel, runId)
    assert.equal(run.status, 'succeeded')
    assert.equal(run.roleSnapshot.builtin, 'codex')
  } finally {
    await fixture.cleanup()
  }
})

test('内置执行者：本机找不到 CLI 时拒绝创建，不写入角色', async () => {
  const fixture = await localKernelFixture(async () => ({ answer: '不应执行' }))
  try {
    const before = (await fixture.snapshot()).roles.length
    await withFakeCli('codex', false, () =>
      assert.rejects(
        () => fixture.command({ type: 'role.ensureBuiltin', cli: 'claude' }),
        /CLI_DISCOVERY/,
      ),
    )
    assert.equal((await fixture.snapshot()).roles.length, before)
  } finally {
    await fixture.cleanup()
  }
})
