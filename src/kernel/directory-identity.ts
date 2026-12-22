import { opendirSync, realpathSync, statSync } from 'node:fs'
import type { Project } from './business-contracts.js'
import type { DirectoryIdentity } from './project-contracts.js'

/**
 * 读取路径当前指向的物理目录身份；不存在、不是目录或列不出内容都算不可访问。
 * 只在事务外调用，不写任何文件。
 */
export const readDirectoryIdentity = (path: string): DirectoryIdentity => {
  try {
    const realPath = realpathSync.native(path)
    // Windows 文件 ID 超出 Number 的安全整数范围，必须用 bigint 读取。
    const stat = statSync(realPath, { bigint: true })
    if (!stat.isDirectory()) throw new Error('NOT_DIRECTORY')
    // Windows 的 access 不检查 ACL，实际打开目录才能发现不可读。
    opendirSync(realPath).closeSync()
    return {
      realPath,
      device: stat.dev.toString(),
      inode: stat.ino.toString(),
    }
  } catch {
    throw new Error('PROJECT_DIRECTORY_UNAVAILABLE')
  }
}

/** 确认命令使用：所有者看到的值必须与现在读到的完全一致，不套用下面的宽松口径。 */
export const identicalDirectory = (
  left: DirectoryIdentity,
  right: DirectoryIdentity,
): boolean =>
  left.realPath === right.realPath &&
  left.device === right.device &&
  left.inode === right.inode

/**
 * 登记身份与当前身份是否为同一目录：
 * - 解析后的路径必须相同；
 * - inode（Windows 为文件 ID）双方非 0 时必须相同；0 表示文件系统不提供，只能退回路径比较；
 * - device 只在 Windows 比较（卷序列号）。POSIX 的设备号在重启或重新挂载后会重新分配，
 *   比较它会误拦未变化的目录；代价是发现不了同一挂载点换成 inode 恰好相同的另一卷。
 * 个别文件系统（FAT、部分网络盘）的 inode 可能自行变化，此时按已变化处理，由所有者重新确认。
 */
export const sameDirectory = (
  recorded: DirectoryIdentity,
  current: DirectoryIdentity,
): boolean =>
  samePath(recorded.realPath, current.realPath) &&
  sameNumber(recorded.inode, current.inode) &&
  (process.platform !== 'win32' || sameNumber(recorded.device, current.device))

/** Windows 与 macOS 默认不区分大小写，仅改大小写的重命名仍是原目录。 */
const samePath = (left: string, right: string): boolean =>
  left === right ||
  (process.platform !== 'linux' && left.toLowerCase() === right.toLowerCase())

const sameNumber = (left: string, right: string): boolean =>
  left === '0' || right === '0' || left === right

export type DirectoryState = 'matched' | 'unrecorded' | 'changed'

/**
 * 旧项目没有身份记录：登记路径入库时已是 realpath，因此以“现在仍解析到自身”为准，
 * 能发现改成链接或上级目录改指向，但发现不了同一路径被换成另一个目录。
 */
export const inspectProjectDirectory = (
  project: Project,
): { state: DirectoryState; current: DirectoryIdentity } => {
  const current = readDirectoryIdentity(project.repositoryPath)
  const recorded = project.directoryIdentity
  if (recorded)
    return {
      state: sameDirectory(recorded, current) ? 'matched' : 'changed',
      current,
    }
  return {
    state: samePath(project.repositoryPath, current.realPath)
      ? 'unrecorded'
      : 'changed',
    current,
  }
}

/**
 * 登记为普通文件夹的项目在执行前核对目录身份，返回当前值供配置指纹使用。
 * 必须先于“是否已成为 Git 仓库”的判断，否则换成别的仓库会绕过核对。
 * 登记为 Git 的项目由工作树边界保护，不在此核对。
 */
export const verifyProjectDirectory = (
  project: Project,
): DirectoryIdentity | undefined => {
  if (project.gitAtRegistration !== false) return undefined
  const { state, current } = inspectProjectDirectory(project)
  if (state === 'changed') throw new Error('PROJECT_DIRECTORY_CHANGED')
  return current
}
