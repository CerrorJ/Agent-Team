import type { CliEvent } from '../cli/types.js'

const detailLimit = 500

/** 常见的密钥写法；只能降低误存的可能，不能当作可靠的脱敏。 */
const secretPatterns: readonly [RegExp, string][] = [
  [/(bearer\s+)[^\s"']+/gi, '$1***'],
  [
    /((?:[\w-]*(?:token|secret|password|passwd|api[_-]?key|access[_-]?key)[\w-]*)["']?\s*[=:]\s*["']?)[^\s"'&]+/gi,
    '$1***',
  ],
  [
    /(--(?:token|secret|password|api-key|access-key)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,
    '$1***',
  ],
  [/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, '$1***@'],
  [/\b(?:sk|ghp|gho|github_pat|xox[abp])[-_][\w-]{12,}/g, '***'],
]

/** 命令保存原文，其他工具保存文件或查询摘要；统一成一行并限制长度。 */
export const activityDetail = (event: CliEvent): string | undefined => {
  if (event.type !== 'tool_start') return undefined
  return activitySummary(event.command ?? event.detail ?? '')
}

export const activitySummary = (value: string): string | undefined => {
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text) return undefined

  const safe = secretPatterns.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    text,
  )

  return safe.length > detailLimit ? `${safe.slice(0, detailLimit - 1)}…` : safe
}
