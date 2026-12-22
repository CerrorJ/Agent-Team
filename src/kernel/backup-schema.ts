import { DatabaseSync } from 'node:sqlite'
import { journalEventsSchema } from './journal-schema.js'
import {
  initializeWorkspaceSchema,
  workspaceSchemaVersions,
} from './workspace-schema.js'

/** 7 是首个支持工作台备份的数据版本，更早版本从未产出过备份归档。 */
const OLDEST_BACKUP_SCHEMA = 7
const expectedSchemas = new Map<number, string>()

/** 由迁移表推导，升版时不需要另行维护白名单；未登记的未来版本自然被拒绝。 */
export const isSupportedBackupSchema = (version: number): boolean =>
  version >= OLDEST_BACKUP_SCHEMA && workspaceSchemaVersions.includes(version)

/** SQLite备份是可执行schema的载体。数据摘要合法仍不能授权触发器、视图或改写的约束。 */
export const verifyBackupSchema = (database: DatabaseSync): void => {
  const version = Number(
    database.prepare('PRAGMA user_version').get()?.user_version,
  )

  if (!isSupportedBackupSchema(version)) throw new Error('BACKUP_INVALID')
  if (!expectedSchemas.has(version)) {
    const reference = new DatabaseSync(':memory:', { allowExtension: false })
    try {
      // 只在新建的内存参考中重放到该版本为止的迁移，绝不迁移源备份。
      reference.exec(journalEventsSchema)
      initializeWorkspaceSchema(reference, version)
      expectedSchemas.set(version, schemaFingerprint(reference))
    } finally {
      reference.close()
    }
  }
  if (schemaFingerprint(database) !== expectedSchemas.get(version))
    throw new Error('BACKUP_INVALID')
}

const schemaFingerprint = (database: DatabaseSync): string =>
  JSON.stringify(
    database
      .prepare(
        'SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name',
      )
      .all()
      .map((row) => ({
        type: row.type,
        name: row.name,
        table: row.tbl_name,
        // 仅规范化引号外空白，不改变字符串常量或带引号标识符的内容。
        sql:
          typeof row.sql === 'string'
            ? row.sql
                .replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\s+/g, (part) =>
                  /^\s+$/.test(part) ? ' ' : part,
                )
                .trim()
            : null,
      })),
  )
