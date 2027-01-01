import type { LocalSkill, LocalSkillSource } from './skill-contracts.js'
import { localSkillFingerprint } from './local-skill-fingerprint.js'

export type DiscoveredSkill = Omit<LocalSkill, 'sources'> & {
  path: string
  source: LocalSkillSource
}
type LocalSkillDirectory = LocalSkill & { path: string }

export const mergeLocalSkills = async (
  discovered: DiscoveredSkill[],
): Promise<LocalSkill[]> => {
  const directories = groupDirectories(discovered)
  const nameCounts = new Map<string, number>()
  for (const { name } of directories)
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)

  // 仅核对同名副本。超出读盘预算或无法核验时保留独立条目，避免隐藏不同的技能。
  const budget = { remaining: 32_000_000 }
  const identical = new Map<string, LocalSkill>()
  const results: LocalSkill[] = []
  for (const { path, ...item } of directories) {
    const { name, sources } = item

    const digest =
      (nameCounts.get(name) ?? 0) > 1
        ? await localSkillFingerprint(path, budget).catch(() => undefined)
        : undefined

    const key = digest && JSON.stringify([name, digest])
    const existing = key ? identical.get(key) : undefined
    if (existing) {
      existing.sources = unionSources(existing.sources, sources)
      continue
    }

    results.push(item)
    if (key) identical.set(key, item)
  }
  return results.sort((first, second) => first.name.localeCompare(second.name))
}

/** 已解析的真实目录相同，即使跨 CLI 使用不同的安装链接也合并。 */
const groupDirectories = (
  discovered: DiscoveredSkill[],
): LocalSkillDirectory[] => {
  const directories = new Map<string, LocalSkillDirectory>()
  for (const {
    path,
    source,
    name,
    description,
    declaredVersion,
  } of discovered) {
    const existing = directories.get(path)
    if (existing) {
      existing.sources = unionSources(existing.sources, [source])
      existing.description ||= description
      continue
    }
    directories.set(path, {
      path,
      name,
      description,
      ...(declaredVersion ? { declaredVersion } : {}),
      sources: [source],
    })
  }
  return [...directories.values()]
}

const unionSources = (
  first: LocalSkillSource[],
  second: LocalSkillSource[],
) => [...new Set([...first, ...second])]
