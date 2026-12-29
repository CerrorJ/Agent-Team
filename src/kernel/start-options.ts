import {
  parseInteractiveClis,
  type InteractiveCli,
} from '../cli/interactive-execution.js'

export interface KernelStartOptions {
  dataDirectory: string
  silent: boolean
  interactiveClis?: InteractiveCli[]
}

const interactiveFlag = '--interactive='

/**
 * 嵌入入口参数：数据目录、可选的 --silent 与 --interactive=<CLI>。
 * 拼写错误必须失败，不能退回会连接飞书的普通启动，也不能悄悄忽略。
 */
export const parseStartOptions = (
  parameters: readonly string[],
): KernelStartOptions => {
  const [dataDirectory, ...flags] = parameters
  if (!dataDirectory) throw new Error('缺少独立数据目录')
  const interactive = flags.filter((flag) => flag.startsWith(interactiveFlag))
  const others = flags.filter((flag) => !flag.startsWith(interactiveFlag))
  if (interactive.length > 1 || others.some((flag) => flag !== '--silent'))
    throw new Error('存在无法识别的内核启动参数')
  return {
    dataDirectory,
    silent: others.includes('--silent'),
    ...(interactive[0]
      ? {
          interactiveClis: parseInteractiveClis(
            interactive[0].slice(interactiveFlag.length),
          ),
        }
      : {}),
  }
}
