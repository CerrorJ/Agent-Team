import {
  downloadSkillTree,
  type SkillBlob,
  type SkillFetch,
  type SkillOrigin,
} from './skill-download.js'

const keptTrees = 4

/**
 * 固定提交的文件清单不会改变，定位与随后的下载共用同一份；
 * GitHub 对匿名清单请求限额很低，同一仓库连续安装多项技能时不能逐项消耗。
 */
export class SkillTrees {
  private readonly trees = new Map<string, SkillBlob[]>()

  constructor(
    private readonly network: { fetcher: SkillFetch; signal: AbortSignal },
  ) {}

  async load(source: SkillOrigin): Promise<SkillBlob[]> {
    const key = `${source.repository.toLowerCase()}@${source.commit}`
    const known = this.trees.get(key)
    if (known) return known
    const tree = await downloadSkillTree({ ...this.network, source })
    this.trees.set(key, tree)
    const oldest = this.trees.keys().next()
    if (this.trees.size > keptTrees && !oldest.done)
      this.trees.delete(oldest.value)
    return tree
  }
}
