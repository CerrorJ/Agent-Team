import { lstat, open, opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { skillSha256 } from './skill-files.js'
import { validateSkillPath } from './skill-paths.js'

type ReadBudget = { remaining: number }
const maxEntries = 200
const maxFileBytes = 2_000_000

/** 摘要覆盖目录内的相对路径、常规文件内容和可执行位；不跟随子级链接。 */
export const localSkillFingerprint = async (
  root: string,
  budget: ReadBudget,
) => {
  const entries = new Map<string, string>()
  const directories = ['']
  while (directories.length) {
    const directory = directories.pop()!
    for await (const entry of await opendir(join(root, directory))) {
      if (entries.size >= maxEntries) return

      const relative = validateSkillPath(
        directory ? `${directory}/${entry.name}` : entry.name,
      )

      if (entry.isDirectory()) {
        directories.push(relative)
        entries.set(relative, 'directory')
        continue
      }
      if (!entry.isFile()) return
      const fingerprint = await fileFingerprint(join(root, relative), budget)
      if (!fingerprint) return
      entries.set(relative, fingerprint)
    }
  }
  if (!entries.has('SKILL.md')) return
  // 排除目录枚举顺序差异。数组保留 UTF-8 文件名及摘要的边界。
  return skillSha256(
    JSON.stringify(
      [...entries.keys()].sort().map((path) => [path, entries.get(path)]),
    ),
  )
}

const fileFingerprint = async (path: string, budget: ReadBudget) => {
  const before = await lstat(path)
  if (
    !before.isFile() ||
    before.size > Math.min(maxFileBytes, budget.remaining)
  )
    return
  budget.remaining -= before.size
  const handle = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(before.size + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    const after = await handle.stat()
    if (
      bytesRead !== before.size ||
      before.ino !== after.ino ||
      before.mtimeMs !== after.mtimeMs
    )
      return
    return `${after.mode & 0o111}:${skillSha256(bytes.subarray(0, bytesRead))}`
  } finally {
    await handle.close()
  }
}
