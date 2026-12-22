import {
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { backupManifestSchema } from './backup-contracts.js'
import { enumerateBackupFiles, physicalPath } from './backup-files.js'
import { FeishuRestoreStore } from './feishu-restore-store.js'
import {
  restoreReceiptSchema,
  type RestoreReceipt,
  type WorkspaceRestoreAbort,
} from './restore-contracts.js'
import { WorkspaceStore } from './workspace-store.js'

const RECEIPT_FILE = 'restore-receipt.json'

export const writeRestoreReceipt = (
  directory: string,
  receipt: Omit<RestoreReceipt, 'format' | 'formatVersion'>,
): void =>
  writeFileSync(
    join(directory, RECEIPT_FILE),
    JSON.stringify(
      restoreReceiptSchema.parse({
        format: 'weftpilot-restore-receipt',
        formatVersion: 1,
        ...receipt,
      }),
    ),
    { flag: 'wx', mode: 0o600, flush: true },
  )

/** 只在复制完成且结构已核对的候选库上写确认标记；备份原件和当前库都不改动。 */
export const markRestoredFeishu = (
  directory: string,
  input: { restoreId: string; backupId: string },
): void => {
  const database = new DatabaseSync(join(directory, 'kernel.sqlite'), {
    allowExtension: false,
  })

  try {
    database.exec('PRAGMA trusted_schema=OFF')
    const store = new WorkspaceStore(database, { initialize: false })
    store.transaction(() => new FeishuRestoreStore(store).mark(input))
  } finally {
    database.close()
  }
}

/** 回执须同时匹配目标目录和来源数据目录，否则视为不归当前工作台所有。 */
export const readRestoreReceipt = (input: {
  targetDirectory: string
  dataDirectory: string
}): RestoreReceipt | null => {
  const path = join(input.targetDirectory, RECEIPT_FILE)
  try {
    const file = lstatSync(path)
    if (!file.isFile() || file.size > 64_000) return null

    const receipt = restoreReceiptSchema.parse(
      JSON.parse(readFileSync(path, 'utf8')),
    )

    return receipt.targetDirectory === resolve(input.targetDirectory) &&
      receipt.sourceDataDirectory === physicalPath(input.dataDirectory)
      ? receipt
      : null
  } catch {
    return null
  }
}

/**
 * 仅删除本工作台准备、从未被内核打开、且内容恰为备份清单的候选目录。
 * 任一条件不能确认就保留；清理失败不影响已经解除的冻结。
 */
export const discardRestoreCandidate = (input: {
  targetDirectory: string
  dataDirectory: string
}): WorkspaceRestoreAbort['candidate'] => {
  if (!existsSync(input.targetDirectory)) return 'absent'
  try {
    if (!isUntouchedCandidate(input)) return 'kept'
    rmSync(input.targetDirectory, { recursive: true })
    return 'removed'
  } catch {
    return 'kept'
  }
}

const isUntouchedCandidate = (input: {
  targetDirectory: string
  dataDirectory: string
}): boolean => {
  const { targetDirectory } = input
  if (!lstatSync(targetDirectory).isDirectory() || !readRestoreReceipt(input))
    return false

  const manifest = backupManifestSchema.parse(
    JSON.parse(readFileSync(join(targetDirectory, 'backup.json'), 'utf8')),
  )

  // 内核一经打开就会留下 instance.sqlite 等额外文件，逐项比对即可识别。
  const expected = [
    ...manifest.files.map((file) => file.path),
    'backup.json',
    RECEIPT_FILE,
  ].sort()

  return (
    JSON.stringify(enumerateBackupFiles(targetDirectory)) ===
    JSON.stringify(expected)
  )
}
