// 版本检查和实际握手共享最低版本，避免界面提前承诺不支持的能力。
export const minimumInteractiveVersion = {
  claude: [2, 1, 332],
  codex: [0, 172, 0],
  agy: [1, 5, 18],
} as const

/** 取文本中第一个三段版本号比较；认不出版本时视为不满足。 */
export const versionAtLeast = (
  text: string,
  oldest: readonly number[],
): boolean => {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text)
  if (!match) return false
  const version = match.slice(1).map(Number)
  const index = version.findIndex((part, i) => part !== oldest[i])
  return index < 0 || version[index]! > oldest[index]!
}
