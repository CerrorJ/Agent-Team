import { z } from 'zod'
import { repositoryParts, type SkillBlob } from './skill-download.js'
import { downloadBytes, downloadMatch, type SkillFetch } from './skill-http.js'
import type { SkillTrees } from './skill-trees.js'
import {
  skillListingSchema,
  skillLocationSchema,
  type SkillListing,
  type SkillLocateInput,
  type SkillLocation,
  type SkillSearchInput,
  type SkillSearchResult,
} from './skill-discovery-contracts.js'

const searchLimit = 100
const listingLimit = 200

const searchResponseSchema = z.object({
  skills: z
    .array(
      z.object({
        source: z.string(),
        skillId: z.string(),
        installs: z.number().catch(0),
      }),
    )
    .max(1000),
})

/**
 * 搜索 skills.sh 收录的公共仓库，并把选中的技能定位到固定提交。
 * 目录内容只用于展示；安装仍须经过来源登记、下载校验、许可证核对和所有者确认。
 */
export class SkillDiscovery {
  constructor(
    private readonly options: {
      fetcher: SkillFetch
      signal: AbortSignal
      trees: SkillTrees
    },
  ) {}

  async search({ query }: SkillSearchInput): Promise<SkillSearchResult> {
    const bytes = await downloadBytes({
      ...this.options,
      url: query ? searchUrl(query) : popularUrl,
      limit: 1_000_000,
    })

    const found = parseSearch(bytes.toString('utf8'))
    const skills = found.flatMap(readListing).slice(0, listingLimit)
    return { skills, omitted: found.length - skills.length }
  }

  async locate(input: SkillLocateInput): Promise<SkillLocation> {
    const commit = await this.headCommit(input)
    const tree = await this.options.trees.load({ ...input, commit })
    const directory = skillDirectory(tree, input.name)
    if (!directory) throw new Error('SKILL_NOT_LOCATED')
    const licensePath = nearestLicense(tree, directory)
    if (!licensePath) throw new Error('SKILL_LICENSE_MISSING')
    return skillLocationSchema.parse({ commit, directory, licensePath })
  }

  /** 用 Git 公开端点取默认分支的当前提交，不占用 GitHub API 的匿名额度。 */
  private async headCommit(input: SkillLocateInput): Promise<string> {
    const match = await downloadMatch({
      ...this.options,
      url: `https://github.com/${repositoryParts(input)}/info/refs?service=git-upload-pack`,
      pattern: /([a-f0-9]{40}) HEAD\0/,
      limit: 64_000,
    })

    if (!match?.[1]) throw new Error('SKILL_SOURCE_INVALID')
    return match[1]
  }
}

const popularUrl = 'https://skills.sh/api/skills/all-time/0'

const searchUrl = (query: string) => {
  const parameters = new URLSearchParams({
    q: query,
    limit: String(searchLimit),
  })

  return `https://skills.sh/api/search?${parameters.toString()}`
}

const parseSearch = (text: string) => {
  try {
    return searchResponseSchema.parse(JSON.parse(text)).skills
  } catch {
    throw new Error('SKILL_SEARCH_FAILED')
  }
}

const readListing = (item: {
  source: string
  skillId: string
  installs: number
}): SkillListing[] => {
  const listing = skillListingSchema.safeParse({
    repository: `https://github.com/${item.source}`,
    name: item.skillId,
    installs: Math.max(0, Math.trunc(item.installs)),
  })

  return listing.success ? [listing.data] : []
}

/** 同名目录可能有多份（各 CLI 的副本）；优先非隐藏目录，再取层级最浅的一份。 */
const skillDirectory = (tree: SkillBlob[], name: string): string | undefined =>
  tree
    .filter((file) => !file.irregular)
    .map((file) => file.path.split('/'))
    .filter((parts) => parts.at(-1) === 'SKILL.md' && parts.at(-2) === name)
    .sort(
      (first, second) =>
        hiddenRank(first) - hiddenRank(second) ||
        first.length - second.length ||
        first.join('/').localeCompare(second.join('/'), 'en'),
    )[0]
    ?.slice(0, -1)
    .join('/')

const hiddenRank = (parts: string[]) =>
  parts.some((part) => part.startsWith('.')) ? 1 : 0

const licenseName =
  /^(?:licen[cs]e|copying|unlicense)(?:[-.](?:md|txt|rst|mit|apache|apache-2\.0))*$/i

/** 技能自带的许可证优先于上级目录，最后才是仓库根目录。 */
const nearestLicense = (
  tree: SkillBlob[],
  directory: string,
): string | undefined => {
  const parts = directory.split('/')
  for (let depth = parts.length; depth >= 0; depth--) {
    const parent = parts.slice(0, depth).join('/')
    const license = tree.find((file) => isLicenseIn(file, parent))
    if (license) return license.path
  }
  return undefined
}

const isLicenseIn = (file: SkillBlob, parent: string): boolean => {
  const slash = file.path.lastIndexOf('/')
  return (
    !file.irregular &&
    file.size > 0 &&
    file.size <= 64_000 &&
    file.path.slice(0, Math.max(slash, 0)) === parent &&
    licenseName.test(file.path.slice(slash + 1))
  )
}
