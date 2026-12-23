import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { WorkspaceStore } from '../src/kernel/workspace-store.js'
import { machineSlots, queueBlocker } from '../src/kernel/queue-rules.js'
import {
  runSchema,
  type RunRole,
  type Run,
} from '../src/kernel/business-contracts.js'

// 受控SQLite排队夹具，仅验证资源规则，不作为CLI执行或进程结束证据。
const role = (): RunRole => ({
  id: randomUUID(),
  version: 1,
  name: '并发角色',
  responsibility: '测试资源边界',
  cli: 'codex',
  model: '',
  permission: 'read-only',
  skills: [],
  createdAt: new Date().toISOString(),
})

const runData = (input: {
  role: RunRole
  projectId: string
  taskId: string
  status: Run['status']
}): Run =>
  runSchema.parse({
    id: randomUUID(),
    version: 1,
    taskId: input.taskId,
    projectId: input.projectId,
    attempt: 1,
    retryOfRunId: null,
    status: input.status,
    roleSnapshot: input.role,
    baselineCommit: 'a'.repeat(40),
    acceptanceSnapshot: '核对排队规则',
    goalSnapshot: '受控资源测试',
    executionBranch: 'fixture',
    workDirectory: 'fixture-worktree',
    createdAt: new Date().toISOString(),
    startedAt: null,
    endedAt: null,
    failureCode: null,
    processState: input.status === 'queued' ? 'not_started' : 'active',
  })

const fixture = (initialRole: RunRole) => {
  const database = new DatabaseSync(':memory:')
  const store = new WorkspaceStore(database)
  const projects = new Set<string>()
  store.transaction(() => store.addRole(initialRole))

  const addRun = (input: {
    role?: RunRole
    projectId?: string
    status: Run['status']
  }): Run => {
    const projectId = input.projectId ?? randomUUID()
    const selectedRole = input.role ?? initialRole
    const taskId = randomUUID()

    const run = runData({
      role: selectedRole,
      projectId,
      taskId,
      status: input.status,
    })

    store.transaction(() => {
      if (!projects.has(projectId)) {
        store.addProject({
          id: projectId,
          version: 1,
          name: '排队项目',
          repositoryPath: `fixture-${projectId}`,
          gitUrl: '',
          defaultBranch: 'main',
          createdAt: new Date().toISOString(),
        })
        projects.add(projectId)
      }
      store.addTask({
        id: taskId,
        version: 1,
        roleId: selectedRole.id,
        projectId,
        title: '排队测试',
        goal: '受控输入',
        acceptanceCriteria: '状态正确',
        status: 'in_progress',
        createdAt: new Date().toISOString(),
      })
      store.addRun(run)
    })
    return run
  }

  return { database, store, addRun }
}

const usedDirectory = (run: Run, workDirectory: string): Run => ({
  ...run,
  workDirectory,
})

test('不同对话互不等待，同一工作目录同时只有一位写者', () => {
  const f = fixture(role())
  try {
    const first = f.addRun({ status: 'running' })
    const { projectId } = first
    const sameDirectory = f.addRun({ projectId, status: 'queued' })
    assert.equal(
      queueBlocker({ store: f.store, run: sameDirectory }),
      'project_busy',
    )
    const other = usedDirectory(sameDirectory, 'another-worktree')
    assert.equal(queueBlocker({ store: f.store, run: other }), undefined)
  } finally {
    f.database.close()
  }
})

test('执行数达到本机上限后排队，未知进程仍封锁所属项目', () => {
  const f = fixture(role())
  try {
    const first = f.addRun({ status: 'running' })
    const { projectId } = first

    const candidate = usedDirectory(
      f.addRun({ projectId, status: 'queued' }),
      'another-worktree',
    )

    for (let index = 1; index < machineSlots; index++)
      f.addRun({ status: 'running' })
    assert.equal(queueBlocker({ store: f.store, run: candidate }), 'capacity')
    f.store.transaction(() =>
      f.store.updateRun({ ...first, version: 2, processState: 'uncertain' }),
    )
    assert.equal(
      queueBlocker({ store: f.store, run: candidate }),
      'uncertain_project',
    )
  } finally {
    f.database.close()
  }
})
