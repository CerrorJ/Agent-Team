import { interactiveClis, type InteractiveCli } from './cli-execution.js'

export interface KernelStartOptions {
  dataDirectory: string
  silent: boolean
  interactiveClis?: InteractiveCli[]
}

const interactiveFlag = '--interactive='

const parseInteractive = (flag: string): InteractiveCli[] => {
  const names = flag.slice(interactiveFlag.length).split(',')
  const known = interactiveClis.filter((cli) => names.includes(cli))
  if (known.length !== names.length) throw new Error('存在不支持双向执行的 CLI')
  return known
}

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
      ? { interactiveClis: parseInteractive(interactive[0]) }
      : {}),
  }
}
