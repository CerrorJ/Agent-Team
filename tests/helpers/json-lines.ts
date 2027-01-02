import { readFileSync } from 'node:fs'

/**
 * 读取另一个进程正在追加的 JSON Lines。文件刚建立时内容为空，末行也可能还没写完，
 * 只解析以换行结尾的完整行，其余留给下一次读取。
 */
export const readJsonLines = <T>(file: string): T[] => {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return text
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line) as T)
}
