import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  readDirectoryIdentity,
  sameDirectory,
} from '../src/kernel/directory-identity.js'
import { executionPlan } from '../src/kernel/execution-plan.js'
import { inspectProject } from '../src/kernel/project-inspection.js'
import { inspectTaskPreflight } from '../src/kernel/task-preflight.js'
import { sharedFolderFixture } from './helpers/shared-folder-fixture.js'

type Fixture = ReturnType<typeof sharedFolderFixture>

const deferred = () => {
  let resolve: () => void = () => undefined

  const promise = new Promise<void>((done) => {
    resolve = done
  })

  return { promise, resolve }
}

const answer = async () => ({ answer: '完成' })

const preflight = (f: Fixture, taskId: string) =>
  inspectTaskPreflight(f.store, {
    operation: 'start',
    id: taskId,
    expectedVersion: 1,
  })

/** 预检阻断、启动被拒，且没有留下 Run 或在当前目录写入文件。 */
const assertRefused = (f: Fixture, code: string) => {
  const taskId = f.addTask()
  const checked = preflight(f, taskId)
  assert.equal(checked.canStart, false)
  assert.equal(checked.configurationFingerprint, null)
  assert.deepEqual(checked.checks, [
    { id: 'directory', state: 'blocked', code },
  ])
  assert.throws(() => f.start(taskId), new RegExp(code))
  assert.equal(f.store.snapshot().runs.length, 0)
  assert.deepEqual(readdirSync(f.other), [])
}

const currentDirectory = (f: Fixture) => {
  const { directory } = inspectProject(f.store, f.projectId)
  assert.ok(directory && directory.state !== 'unavailable')
  return directory
}

test('登记普通文件夹时记录物理目录身份，未变化时预检通过', async () => {
  const f = sharedFolderFixture(answer)
  try {
    assert.deepEqual(
      f.project().directoryIdentity,
      readDirectoryIdentity(f.folder),
    )
    assert.equal(currentDirectory(f).state, 'matched')
    const checked = preflight(f, f.addTask())
    assert.equal(
      checked.checks.find((check) => check.id === 'git')?.code,
      'SHARED_FOLDER_READY',
    )
    const run = await f.waitForRun(f.start(f.addTask()))
    assert.equal(run.status, 'succeeded')
  } finally {
    await f.cleanup()
  }
})

test('目录改为指向别处的链接后，预检与启动都在创建Run前拒绝', async () => {
  const f = sharedFolderFixture(answer)
  try {
    f.redirect()
    assertRefused(f, 'PROJECT_DIRECTORY_CHANGED')
    const directory = currentDirectory(f)
    assert.equal(directory.state, 'changed')
    assert.equal(directory.current.realPath, realpathSync.native(f.other))
  } finally {
    await f.cleanup()
  }
})

test('同一路径重建的目录不是登记的目录', async () => {
  const f = sharedFolderFixture(answer)
  try {
    f.rebuild()
    assertRefused(f, 'PROJECT_DIRECTORY_CHANGED')
  } finally {
    await f.cleanup()
  }
})

test('换成另一个Git仓库不能绕过核对去建立工作树', async () => {
  const f = sharedFolderFixture(answer)
  try {
    f.rebuild()

    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: f.folder, stdio: 'pipe' })

    git(['init', '-b', 'main'])
    git([
      ...['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'],
      ...['commit', '--allow-empty', '-m', 'baseline'],
    ])
    assertRefused(f, 'PROJECT_DIRECTORY_CHANGED')
  } finally {
    await f.cleanup()
  }
})

test('目录移走或变成文件时报告不可访问，而不是就绪', async () => {
  const f = sharedFolderFixture(answer)
  try {
    f.moveAway()
    assertRefused(f, 'PROJECT_DIRECTORY_UNAVAILABLE')
    assert.deepEqual(inspectProject(f.store, f.projectId).directory, {
      state: 'unavailable',
      code: 'PROJECT_DIRECTORY_UNAVAILABLE',
    })
    writeFileSync(f.folder, '不是目录')
    assertRefused(f, 'PROJECT_DIRECTORY_UNAVAILABLE')
  } finally {
    await f.cleanup()
  }
})

test(
  '没有读取权限的目录按不可访问处理',
  { skip: process.getuid?.() === 0 ? 'root 不受目录权限约束' : false },
  async () => {
    const f = sharedFolderFixture(answer)
    const windows = process.platform === 'win32'

    const icacls = (...args: string[]) =>
      execFileSync('icacls', [f.folder, ...args], { stdio: 'ignore' })

    try {
      if (windows) icacls('/deny', '*S-1-1-0:(RD)')
      else chmodSync(f.folder, 0)
      assertRefused(f, 'PROJECT_DIRECTORY_UNAVAILABLE')
    } finally {
      if (windows) icacls('/remove:d', '*S-1-1-0')
      else chmodSync(f.folder, 0o700)
      await f.cleanup()
    }
  },
)

for (const [name, change, code] of [
  ['改指向', 'redirect', 'PROJECT_DIRECTORY_CHANGED'],
  ['移走', 'moveAway', 'PROJECT_DIRECTORY_UNAVAILABLE'],
] as const)
  test(`排队期间目录${name}，执行前拦住且不启动CLI`, async () => {
    const started = deferred()
    const gate = deferred()
    let calls = 0

    const f = sharedFolderFixture(async () => {
      calls++
      started.resolve()
      await gate.promise
      return { answer: '完成' }
    })

    try {
      const first = f.start(f.addTask())
      const queued = f.start(f.addTask())
      // 第一个 Run 已进入 CLI 后再改目录，此时第二个仍在排队。
      await started.promise
      f[change]()
      gate.resolve()
      await f.waitForRun(first)
      const run = await f.waitForRun(queued)
      assert.equal(run.status, 'failed')
      assert.equal(run.failureCode, code)
      assert.equal(calls, 1)
      assert.deepEqual(readdirSync(f.other), [])
    } finally {
      gate.resolve()
      await f.cleanup()
    }
  })

test('旧项目没有身份字段时仍可执行，改指向仍被拦住', async () => {
  const f = sharedFolderFixture(answer)
  try {
    f.forgetIdentity()
    assert.equal(currentDirectory(f).state, 'unrecorded')
    const run = await f.waitForRun(f.start(f.addTask()))
    assert.equal(run.status, 'succeeded')
    assert.equal(f.project().directoryIdentity, undefined)
    f.redirect()
    assert.equal(currentDirectory(f).state, 'changed')
    assert.throws(() => f.start(f.addTask()), /PROJECT_DIRECTORY_CHANGED/)
  } finally {
    await f.cleanup()
  }
})

test('旧项目在预检后被同路径替换，配置指纹使启动失效', async () => {
  const f = sharedFolderFixture(answer)
  try {
    f.forgetIdentity()

    const start = {
      type: 'run.start' as const,
      taskId: f.addTask(),
      expectedVersion: 1,
    }

    const expectedConfigurationFingerprint = executionPlan(
      f.store,
      start,
    ).configurationFingerprint

    f.rebuild()
    assert.throws(
      () => f.command({ ...start, expectedConfigurationFingerprint }),
      /PREFLIGHT_CHANGED/,
    )
    assert.equal(f.store.snapshot().runs.length, 0)
  } finally {
    await f.cleanup()
  }
})

test('确认命令只更新身份：版本冲突与身份再次变化都拒绝，历史Run不变', async () => {
  const f = sharedFolderFixture(answer)
  try {
    await f.waitForRun(f.start(f.addTask()))
    const history = f.store.snapshot().runs
    f.redirect()
    const before = f.project()
    const seen = currentDirectory(f).current

    const confirm = {
      type: 'project.confirmDirectory' as const,
      projectId: f.projectId,
      expectedVersion: before.version,
      expectedIdentity: seen,
    }

    assert.throws(
      () => f.command({ ...confirm, expectedVersion: before.version + 1 }),
      /VERSION_CONFLICT/,
    )
    assert.throws(
      () =>
        f.command({
          ...confirm,
          expectedIdentity: before.directoryIdentity!,
        }),
      /PROJECT_DIRECTORY_CHANGED/,
    )
    assert.deepEqual(f.project(), before)

    f.command(confirm)
    assert.deepEqual(f.project(), {
      ...before,
      version: before.version + 1,
      directoryIdentity: seen,
    })
    assert.deepEqual(f.store.snapshot().runs, history)
    assert.throws(() => f.command(confirm), /VERSION_CONFLICT/)
    const run = await f.waitForRun(f.start(f.addTask()))
    assert.equal(run.status, 'succeeded')
  } finally {
    await f.cleanup()
  }
})

test('目录不可访问时不能确认', async () => {
  const f = sharedFolderFixture(answer)
  try {
    const project = f.project()
    f.moveAway()
    assert.throws(
      () =>
        f.command({
          type: 'project.confirmDirectory',
          projectId: f.projectId,
          expectedVersion: project.version,
          expectedIdentity: project.directoryIdentity!,
        }),
      /PROJECT_DIRECTORY_UNAVAILABLE/,
    )
    assert.deepEqual(f.project(), project)
  } finally {
    await f.cleanup()
  }
})

test('身份比较口径：inode 为 0 退回路径比较，device 只在 Windows 生效', () => {
  const recorded = {
    realPath: join('/', 'work', 'notes'),
    device: '7',
    inode: '42',
  }

  const windows = process.platform === 'win32'
  assert.equal(sameDirectory(recorded, { ...recorded, inode: '43' }), false)
  assert.equal(sameDirectory(recorded, { ...recorded, inode: '0' }), true)
  assert.equal(sameDirectory(recorded, { ...recorded, device: '0' }), true)
  assert.equal(sameDirectory(recorded, { ...recorded, device: '8' }), !windows)
  assert.equal(
    sameDirectory(recorded, { ...recorded, realPath: join('/', 'other') }),
    false,
  )
  assert.equal(
    sameDirectory(recorded, {
      ...recorded,
      realPath: join('/', 'work', 'NOTES'),
    }),
    process.platform !== 'linux',
  )
})
