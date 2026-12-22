export interface KernelStartOptions {
  dataDirectory: string
  silent: boolean
}

/** 嵌入入口参数：数据目录与可选的 --silent。拼写错误必须失败，不能退回会连接飞书的普通启动。 */
export const parseStartOptions = (
  parameters: readonly string[],
): KernelStartOptions => {
  const [dataDirectory, ...flags] = parameters
  if (!dataDirectory) throw new Error('缺少独立数据目录')
  if (flags.some((flag) => flag !== '--silent'))
    throw new Error('存在无法识别的内核启动参数')
  return { dataDirectory, silent: flags.includes('--silent') }
}
