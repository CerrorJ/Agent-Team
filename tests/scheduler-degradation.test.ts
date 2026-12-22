import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mock, test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import type { EmbeddedKernel } from '../src/kernel/kernel.js'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { fulfillTrial } from './helpers/role-trial-fixture.js'
import {
  createTask,
  heldExecution,
  startTask,
  until,
  type TeamFixture,
} from './helpers/scheduler-fixture.js'
import { skillFixtureFetch } from './helpers/skill-fixture.js'
import { enableTestRole, teamFixture } from './helpers/team-fixture.js'

const health = async (kernel: EmbeddedKernel) => {
  const response = await kernel.dispatch({
    protocolVersion: 1,
    requestId: randomUUID(),
    method: 'kernel.health',
  })

  assert.equal(response.status, 'completed')
  return response.result
}

const secondProject = async (fixture: TeamFixture) => {
  const source = (await fixture.snapshot()).projects[0]!.repositoryPath
  const repositoryPath = join(dirname(source), 'second')
  execFileSync('git', ['clone', '--no-local', source, repositoryPath], {
    stdio: 'ignore',
  })
  return fixture.command({
    type: 'project.create',
    name: '第二项目',
    repositoryPath,
    defaultBranch: 'main',
  })
}

/** 让 SQLite 真实拒绝写入“已完成/失败”，其余状态仍可写。 */
const refuseOutcomes = (dataDirectory: string) => {
  const database = new DatabaseSync(join(dataDirectory, 'kernel.sqlite'))
  database.exec(`CREATE TRIGGER refuse_outcome BEFORE UPDATE ON runs
    WHEN NEW.state IN ('succeeded','failed')
    BEGIN SELECT RAISE(ABORT, 'injected storage failure'); END`)
  return () => {
    if (!database.isOpen) return
    database.exec('DROP TRIGGER refuse_outcome')
    database.close()
  }
}

test('SQLite 写入失败进入可见降级：拒绝新执行，其他活动执行仍可停止，结果补写后可退出', async () => {
  const { held, execute } = heldExecution()
  const fixture = await teamFixture(execute)
  let restore = () => {}
  try {
    const otherRole = await enableTestRole(fixture, '开发者二')
    const otherProject = await secondProject(fixture)
    const { projectId, roleId } = fixture
    const broken = await startTask(fixture, { projectId, roleId })

    const running = await startTask(fixture, {
      projectId: otherProject,
      roleId: otherRole,
    })

    const waiting = await createTask(fixture, { projectId, roleId })
    await until(() => held.length === 2)
    assert.deepEqual(await health(fixture.kernel), { state: 'running' })

    restore = refuseOutcomes(fixture.dataDirectory)
    held[0]!({ answer: '无法落库的结果' })
    await until(
      async () =>
        ((await health(fixture.kernel)) as { state: string }).state ===
        'degraded',
    )
    assert.deepEqual(await health(fixture.kernel), {
      state: 'degraded',
      code: 'SCHEDULER_DEGRADED',
    })
    await assert.rejects(
      fixture.command({
        type: 'run.start',
        taskId: waiting,
        expectedVersion: 1,
      }),
      /SCHEDULER_DEGRADED/,
    )
    assert.equal((await fixture.snapshot()).runs.length, 4)

    const active = (await fixture.snapshot()).runs.find(
      (run) => run.id === running,
    )!

    assert.equal(active.status, 'running')
    await fixture.command({
      type: 'run.stop',
      runId: running,
      expectedVersion: active.version,
    })
    assert.equal((await waitForRun(fixture.kernel, running)).status, 'stopped')

    await assert.rejects(fixture.kernel.shutdown(), /STATE_UNCERTAIN/)
    restore()
    await fixture.kernel.shutdown()

    const database = new DatabaseSync(
      join(fixture.dataDirectory, 'kernel.sqlite'),
    )

    assert.equal(
      database.prepare('SELECT state FROM runs WHERE id=?').get(broken)?.state,
      'failed',
    )
    database.close()
  } finally {
    restore()
    await fixture.cleanup()
  }
})

test('调度读取异常不冒泡给已提交的命令；降级后停止仍送达活动进程', async () => {
  const { held, execute } = heldExecution()
  const fixture = await teamFixture(execute)

  const database = new DatabaseSync(
    join(fixture.dataDirectory, 'kernel.sqlite'),
  )

  try {
    const { projectId, roleId } = fixture
    const running = await startTask(fixture, { projectId, roleId })
    await until(() => held.length === 1)
    // 损坏一条无关任务，使全局调度步骤失败，但活动 Run 自身仍可读写。
    const damaged = await createTask(fixture, { projectId, roleId })
    database.prepare("UPDATE tasks SET data='broken' WHERE id=?").run(damaged)
    await until(
      async () =>
        ((await health(fixture.kernel)) as { state: string }).state ===
        'degraded',
    )

    const response = await fixture.kernel.dispatch({
      protocolVersion: 1,
      requestId: randomUUID(),
      method: 'workspace.run',
      id: running,
    })

    assert.equal(response.status, 'completed')
    const { version } = response.result as { version: number }
    await fixture.command({
      type: 'run.stop',
      runId: running,
      expectedVersion: version,
    })
    await until(
      () =>
        database.prepare('SELECT state FROM runs WHERE id=?').get(running)
          ?.state === 'stopped',
    )
  } finally {
    database.close()
    await fixture.cleanup()
  }
})

const installSkill = async (
  fixture: Awaited<ReturnType<typeof localKernelFixture>>,
) => {
  const sourceId = await fixture.command({
    type: 'skill.source.save',
    expectedVersion: 0,
    name: '合成来源',
    repository: 'https://github.com/example/skills',
    commit: 'a'.repeat(40),
  })

  const importId = await fixture.command({
    type: 'skill.import',
    sourceId,
    sourceVersion: 1,
    directory: 'skills/test-skill',
    licensePath: 'LICENSE',
  })

  const imported = async () =>
    (await fixture.snapshot()).skillImports.find((item) => item.id === importId)

  await until(async () => (await imported())?.state === 'preview_ready')
  const preview = (await imported())!
  await fixture.command({
    type: 'skill.activate',
    id: importId,
    expectedVersion: preview.version,
    digest: preview.package!.digest,
  })
  await until(async () => (await fixture.snapshot()).skills.length === 1)
  return (await fixture.snapshot()).skills[0]!
}

/** 只让共享技能目录的删除失败，其他文件操作保持真实。 */
const failSkillRemoval = () => {
  const original = fs.rmSync

  const mocked = mock.method(
    fs,
    'rmSync',
    (path: fs.PathLike, options?: fs.RmOptions) => {
      if (String(path).includes('.weftpilot-skills-'))
        throw Object.assign(new Error(`EBUSY: ${String(path)}`), {
          code: 'EBUSY',
        })
      original(path, options)
    },
  )

  syncBuiltinESMExports()
  return () => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
}

test('共享技能目录清理失败只记到该 Run：保留成功结果，不降级，后续任务照常执行', async () => {
  const fixture = await localKernelFixture(
    async (options) => fulfillTrial(options) ?? { answer: '已完成' },
    { skillFetch: skillFixtureFetch() },
  )

  let restore = () => {}
  try {
    const skill = await installSkill(fixture)
    const folder = join(fixture.directory, 'notes')
    mkdirSync(folder)

    const projectId = await fixture.command({
      type: 'project.create',
      name: '普通目录',
      repositoryPath: folder,
      defaultBranch: 'main',
    })

    const roleId = await fixture.command({
      type: 'role.save',
      expectedVersion: 0,
      name: '技能角色',
      responsibility: '验证清理',
      cli: 'codex',
      model: '',
      permission: 'workspace-write',
      skills: [{ id: skill.id, digest: skill.digest }],
    })

    const trial = await fixture.command({
      type: 'role.trial',
      roleId,
      expectedRoleVersion: 1,
      projectId,
    })

    await waitForRun(fixture.kernel, trial)

    const readiness = (await fixture.snapshot()).roleReadiness.find(
      (item) => item.roleId === roleId,
    )!

    await fixture.command({
      type: 'role.setEnabled',
      roleId,
      expectedRoleVersion: 1,
      expectedReadinessVersion: readiness.version,
      enabled: true,
    })

    restore = failSkillRemoval()
    const first = await startTask(fixture, { projectId, roleId })
    assert.equal((await waitForRun(fixture.kernel, first)).status, 'succeeded')
    assert.ok(existsSync(join(folder, `.weftpilot-skills-${first}`)))
    const state = await fixture.snapshot()
    assert.ok(state.deliveries.some((item) => item.runId === first))
    assert.deepEqual(
      state.logs
        .filter((item) => item.runId === first)
        .map((item) => item.label)
        .filter((label) => label.startsWith('skill_cleanup')),
      ['skill_cleanup_failed:EBUSY'],
    )
    assert.deepEqual(await health(fixture.kernel), { state: 'running' })

    const second = await startTask(fixture, { projectId, roleId })
    assert.equal((await waitForRun(fixture.kernel, second)).status, 'succeeded')
  } finally {
    restore()
    await fixture.cleanup()
  }
})
