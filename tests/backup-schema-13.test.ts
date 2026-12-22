import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createKernel } from '../src/kernel/kernel.js'
import {
  DATA_SCHEMA_VERSION,
  backupInspectionSchema,
} from '../src/kernel/protocol.js'
import { workspaceSchemaVersions } from '../src/kernel/workspace-schema.js'
import {
  isSupportedBackupSchema,
  verifyBackupSchema,
} from '../src/kernel/backup-schema.js'
import { inspectBackup } from '../src/kernel/backup-validation.js'
import {
  localKernelFixture,
  readSnapshot,
} from './helpers/local-kernel-fixture.js'
import { workspaceFixture } from './helpers/run-fixture.js'
import { syntheticBinding } from './helpers/role-feishu-fixture.js'
import { schema13Sql } from './helpers/schema-13.js'
import { ask, writeSchema13Archive } from './helpers/restore-fixture.js'

const terminal = {
  status: 'succeeded',
  processState: 'confirmed_ended',
} as const

/** 0.20.1 时期的业务数据：一个绑定私聊的角色，两次已结束执行，其中一次有消息回执。 */
const historicalWorkspace = () => {
  const { store, database, run } = workspaceFixture({ persistRun: false })
  const binding = syntheticBinding('a')
  const role = { ...run.roleSnapshot, id: randomUUID(), feishuBinding: binding }
  const first = { ...run, ...terminal, roleSnapshot: role }
  store.transaction(() => {
    store.addRole(role)
    store.addRun(first)
    store.addRun({ ...first, id: randomUUID(), attempt: 2 })
  })
  database
    .prepare(
      "INSERT INTO role_feishu_messages(binding_id,run_id,sequence,message_id) VALUES(?,?,1,'om_old')",
    )
    .run(binding.id, first.id)
  return { store, database }
}

test('0.20.1 的 schema 13 归档可预览、恢复、升版，业务数据逐项一致且原件字节不变', async () => {
  const fixture = await localKernelFixture(async () => ({ answer: 'unused' }))
  const { store, database } = historicalWorkspace()
  let restored: ReturnType<typeof createKernel> | undefined
  try {
    const expected = store.snapshot()
    const backupDirectory = join(fixture.directory, 'schema-13')
    const manifest = writeSchema13Archive(database, backupDirectory)
    const bytes = readFileSync(join(backupDirectory, 'kernel.sqlite'))

    const preview = backupInspectionSchema.parse(
      await ask(fixture.kernel, {
        method: 'workspace.backup.inspect',
        backupDirectory,
      }),
    )

    assert.equal(preview.manifest.dataSchemaVersion, 13)
    assert.equal(preview.tasks, 1)
    assert.deepEqual(preview.feishu, {
      requiresConfirmation: true,
      workspace: false,
      roles: 1,
      projects: 0,
      deliveredMessages: 1,
      missingReceipts: 1,
    })
    const targetDirectory = join(fixture.directory, 'restored')

    const result = await ask<{ id: string }>(fixture.kernel, {
      method: 'workspace.restore',
      backupDirectory,
      targetDirectory,
      expectedManifestDigest: preview.manifestDigest,
    })

    assert.equal(result.id, manifest.id)
    restored = createKernel({
      dataDirectory: targetDirectory,
      sourceCommit: 'a'.repeat(40),
    })
    const actual = await readSnapshot(restored)
    // 唯一差异是恢复时追加的飞书待确认事件推进了游标。
    assert.deepEqual({ ...actual, cursor: 0 }, { ...expected, cursor: 0 })
    assert.equal(actual.cursor, expected.cursor + 1)
    await restored.shutdown()
    const upgraded = new DatabaseSync(join(targetDirectory, 'kernel.sqlite'))
    try {
      assert.equal(
        upgraded.prepare('PRAGMA user_version').get()?.user_version,
        DATA_SCHEMA_VERSION,
      )
      verifyBackupSchema(upgraded)
    } finally {
      upgraded.close()
    }
    assert.deepEqual(
      readFileSync(join(backupDirectory, 'kernel.sqlite')),
      bytes,
    )
  } finally {
    await restored?.shutdown()
    database.close()
    await fixture.cleanup()
  }
})

test('受支持的备份版本由迁移表推导；未来、过旧及未知版本仍被拒绝', async () => {
  assert.equal(workspaceSchemaVersions.at(-1), DATA_SCHEMA_VERSION)
  for (let version = 7; version <= DATA_SCHEMA_VERSION; version++)
    assert.equal(isSupportedBackupSchema(version), true, String(version))
  for (const version of [0, 1, 6, 12.5, DATA_SCHEMA_VERSION + 1, 999])
    assert.equal(isSupportedBackupSchema(version), false, String(version))

  const fixture = await localKernelFixture(async () => ({ answer: 'unused' }))
  const { database } = historicalWorkspace()
  try {
    const directory = join(fixture.directory, 'schema-13')
    const manifest = writeSchema13Archive(database, directory)
    for (const dataSchemaVersion of [6, DATA_SCHEMA_VERSION + 1]) {
      writeFileSync(
        join(directory, 'backup.json'),
        JSON.stringify({ ...manifest, dataSchemaVersion }),
      )
      assert.throws(
        () => inspectBackup(directory),
        /BACKUP_VERSION_INCOMPATIBLE/,
      )
    }
    // 清单自称 12 而数据库是 13：版本受支持，但不能冒充。
    writeFileSync(
      join(directory, 'backup.json'),
      JSON.stringify({ ...manifest, dataSchemaVersion: 12 }),
    )
    assert.throws(() => inspectBackup(directory), /BACKUP_INVALID/)
    assert.equal(existsSync(join(directory, 'kernel.sqlite-wal')), false)
  } finally {
    database.close()
    await fixture.cleanup()
  }
})

test('schema 13 结构被改写或混入 14 的表时拒绝', () => {
  for (const extra of [
    '',
    'CREATE VIEW extra AS SELECT * FROM projects;',
    'CREATE TABLE project_feishu(project_id TEXT PRIMARY KEY);',
  ]) {
    const database = new DatabaseSync(':memory:')
    try {
      database.exec(schema13Sql + extra)
      if (extra)
        assert.throws(() => verifyBackupSchema(database), /BACKUP_INVALID/)
      else verifyBackupSchema(database)
    } finally {
      database.close()
    }
  }
})
