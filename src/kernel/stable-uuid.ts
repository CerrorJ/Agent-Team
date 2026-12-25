import { createHash } from 'node:crypto'

/** 由固定内容得到固定 UUID，平台重投同一事件时落在同一条幂等回执上。 */
export const stableUuid = (text: string): string => {
  const hex = createHash('sha256').update(text).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
