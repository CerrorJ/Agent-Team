import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runSchema, taskSchema } from '../src/kernel/business-contracts.js'
import { LocalScheduler } from '../src/kernel/local-scheduler.js'
import { prepareRunCommand } from '../src/kernel/run-commands.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import { preflightFixture } from './helpers/preflight-fixture.js'
import { workspaceFixture } from './helpers/run-fixture.js'
import { runWorkDirectory } from '../src/kernel/git-workspace.js'

/** 自定义模型需要宿主凭据；测试控制凭据何时返回，以固定停止发生的时刻。 */
const delayedCredentialFixture = () => {
  const fixture = preflightFixture()
  const temporary = ownedTempDirectory('weftpilot-stop-race-')
  const { store } = fixture
  const executed: string[] = []
  let release = (_secret: string): void => {}
  let requested = false

  const run = {
    ...fixture.run,
    workDirectory: runWorkDirectory({
      dataDirectory: temporary.directory,
      runId: fixture.run.id,
    }),
    executionBranch: `weftpilot/run-${fixture.run.id}`,
    roleSnapshot: {
      ...fixture.run.roleSnapshot,
      modelProfileSnapshot: {
        id: randomUUID(),
        version: 1,
        name: '受控模型',
        cli: 'codex' as const,
        provider: 'openai-compatible' as const,
        model: 'fixture',
        baseUrl: 'https://model.invalid/v1',
        credentialRef: `model-${randomUUID()}`,
        reasoningEffort: '' as const,
        createdAt: new Date().toISOString(),
      },
    },
  }

  store.transaction(() => store.addRun(run))

  const scheduler = new LocalScheduler({
    store,
    dataDirectory: temporary.directory,
    credentials: () =>
      new Promise((resolve) => {
        requested = true
        release = resolve
      }),
    execute: async ({ cwd }) => {
      executed.push(cwd)
      return { answer: '已执行' }
    },
  })

  return {
    store,
    run,
    scheduler,
    executed,
    release: () => release('fixture-secret'),
    current: () => store.get('runs', run.id, runSchema),
    started: async () => {
      scheduler.kick()
      for (let attempt = 0; attempt < 100 && !requested; attempt++)
        await delay(10)
      assert.ok(requested)
    },
    ended: async () => {
      for (
        let attempt = 0;
        attempt < 250 &&
        store.get('runs', run.id, runSchema).processState !== 'confirmed_ended';
        attempt++
      )
        await delay(20)
    },
    cleanup: async () => {
      release('fixture-secret')
      await scheduler.shutdown()
      fixture.cleanup()
      temporary.remove()
    },
  }
}

test('等待凭据时受理停止：凭据返回后不建工作树、不拉起 CLI，最终为已停止', async () => {
  const fixture = delayedCredentialFixture()
  const { store, run } = fixture
  try {
    await fixture.started()
    assert.equal(fixture.current().status, 'preparing')
    store.transaction(
      prepareRunCommand({
        store,
        dataDirectory: 'unused',
        command: {
          type: 'run.stop',
          runId: run.id,
          expectedVersion: fixture.current().version,
        },
      }),
    )
    // 不先触发调度：仅凭持久状态也必须在接触文件系统前发现停止。
    fixture.release()
    await fixture.ended()
    assert.equal(fixture.current().status, 'stopped')
    assert.equal(fixture.current().failureCode, null)
    assert.equal(existsSync(run.workDirectory), false)
    assert.deepEqual(fixture.executed, [])
    assert.equal(store.get('tasks', run.taskId, taskSchema).status, 'ready')
  } finally {
    await fixture.cleanup()
  }
})

test('等待凭据时完全退出：同样不接触文件系统，退出得到确认', async () => {
  const fixture = delayedCredentialFixture()
  try {
    await fixture.started()
    const stopping = fixture.scheduler.shutdown()
    fixture.release()
    await stopping
    assert.equal(fixture.current().status, 'stopped')
    assert.equal(existsSync(fixture.run.workDirectory), false)
    assert.deepEqual(fixture.executed, [])
  } finally {
    await fixture.cleanup()
  }
})

test('对照：没有停止时，同一夹具在凭据返回后会建立工作树并执行', async () => {
  const fixture = delayedCredentialFixture()
  try {
    await fixture.started()
    assert.equal(existsSync(fixture.run.workDirectory), false)
    fixture.release()
    await fixture.ended()
    assert.equal(fixture.current().status, 'succeeded')
    assert.deepEqual(fixture.executed, [fixture.run.workDirectory])
    assert.ok(existsSync(fixture.run.workDirectory))
  } finally {
    await fixture.cleanup()
  }
})

test('本次生命周期内终止未被确认时，先停完其他进程再以待确认拒绝退出', async () => {
  const { database, store, run } = workspaceFixture()
  try {
    // 共享目录指向测试工作目录，仅作只读校验，不建立工作树。
    const project = store.database.prepare('SELECT data FROM projects').get()
    store.database.prepare('UPDATE projects SET data=?').run(
      JSON.stringify({
        ...JSON.parse(String(project?.data)),
        repositoryPath: process.cwd(),
        gitAtRegistration: false,
      }),
    )
    store.transaction(() =>
      store.updateRun({
        ...run,
        version: 2,
        workspaceMode: 'shared',
        workDirectory: process.cwd(),
      }),
    )
    let aborted = false

    const scheduler = new LocalScheduler({
      store,
      dataDirectory: 'unused',
      execute: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            aborted = true
            reject(new Error('STATE_UNCERTAIN'))
          })
        }),
    })

    scheduler.kick()
    for (
      let attempt = 0;
      attempt < 250 &&
      store.get('runs', run.id, runSchema).status !== 'running';
      attempt++
    )
      await delay(10)
    await assert.rejects(scheduler.shutdown(), /STATE_UNCERTAIN/)
    assert.equal(aborted, true)
    assert.equal(store.get('runs', run.id, runSchema).processState, 'uncertain')
    // 重复请求退出不会把同一次生命周期的未确认终止当成历史遗留。
    await assert.rejects(scheduler.shutdown(), /STATE_UNCERTAIN/)
  } finally {
    database.close()
  }
})
