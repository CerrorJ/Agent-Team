import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import {
  localSkillsSchema,
  type LocalSkill,
  type LocalSkillSource,
} from './skill-contracts.js'
import { readSkillMetadata } from './skill-metadata.js'
import { validateSkillPath } from './skill-paths.js'
import {
  mergeLocalSkills,
  type DiscoveredSkill,
} from './local-skill-deduplication.js'

type SkillRoot = { source: LocalSkillSource; path: string }

/** 只盘点用户级技能。返回名称和描述，文件路径与指令正文留在本机内核。 */
export const scanLocalSkills = async (
  home = homedir(),
  env = process.env,
): Promise<LocalSkill[]> => {
  const candidates: SkillRoot[] = [
    { source: 'agents', path: join(home, '.agents', 'skills') },
    { source: 'codex', path: skillsPath(env.CODEX_HOME, join(home, '.codex')) },
    {
      source: 'claude',
      path: skillsPath(env.CLAUDE_CONFIG_DIR, join(home, '.claude')),
    },
  ]

  const roots: SkillRoot[] = []
  for (const item of candidates) {
    const path = await realpath(item.path).catch(ignoreMissing)
    if (path) roots.push({ ...item, path })
  }
  const entries = await Promise.all(roots.map((root) => scanRoot(root, roots)))
  return localSkillsSchema.parse(await mergeLocalSkills(entries.flat()))
}

const skillsPath = (configured: string | undefined, fallback: string) => {
  const path = configured?.trim()
  return join(path && isAbsolute(path) ? path : fallback, 'skills')
}

const ignoreMissing = (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
  throw error
}

const scanRoot = async (
  root: SkillRoot,
  roots: SkillRoot[],
): Promise<DiscoveredSkill[]> => {
  const directory = await opendir(root.path).catch(ignoreMissing)
  const skills: DiscoveredSkill[] = []
  if (!directory) return skills
  let inspected = 0
  for await (const entry of directory) {
    if (inspected++ === 200) break
    if (
      entry.name.startsWith('.') ||
      (!entry.isDirectory() && !entry.isSymbolicLink())
    )
      continue

    const record = await readEntry(root, entry.name, roots).catch(
      () => undefined,
    )

    if (record) skills.push(record)
  }
  return skills.sort((first, second) => first.name.localeCompare(second.name))
}

const readEntry = async (
  root: SkillRoot,
  name: string,
  roots: SkillRoot[],
): Promise<DiscoveredSkill | undefined> => {
  validateSkillPath(name)
  const path = await realpath(join(root.path, name))
  // 安装工具可将技能链接到另一个已知目录。拒绝跳出这些目录的链接。
  if (!roots.some((item) => isChild(item.path, path))) return
  const file = join(path, 'SKILL.md')
  if (!(await lstat(file)).isFile()) return
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(8192)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const text = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '')
    return {
      source: root.source,
      name,
      ...metadataOf(text, name),
      path,
    }
  } finally {
    await handle.close()
  }
}

const isChild = (root: string, path: string) => {
  const child = relative(root, path)
  return (
    !!child &&
    child !== '..' &&
    !child.startsWith(`..${sep}`) &&
    !isAbsolute(child)
  )
}

const metadataOf = (text: string, directory: string) => {
  try {
    const meta = readSkillMetadata({ text, directory })
    const raw = meta.version ?? meta.metadata?.version

    const version =
      typeof raw === 'number' || typeof raw === 'string' ? String(raw) : ''

    return {
      description: meta.description,
      ...(/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$/.test(version)
        ? { declaredVersion: version }
        : {}),
    }
  } catch {
    // 非标准本地技能仍可盘点，不用正文替代描述。
    return { description: '' }
  }
}
