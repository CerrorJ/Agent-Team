import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { projectSchema, runSchema } from './business-contracts.js'
import { verifyProjectDirectory } from './directory-identity.js'
import type { WorkspaceStore } from './workspace-store.js'

const execute = promisify(execFile)

const projectDirectory = (store: WorkspaceStore, id: string) => {
  const project = store.get('projects', id, projectSchema)
  verifyProjectDirectory(project)
  return project.repositoryPath
}

/** 只投影已登记项目的 Git 跟踪路径，不向窗口提供磁盘读写或任意路径参数。 */
export const projectFiles = async (store: WorkspaceStore, id: string) => {
  const cwd = projectDirectory(store, id)

  const { stdout } = await execute(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'ls-files', '-z'],
    { cwd, timeout: 10000, maxBuffer: 16000000, windowsHide: true },
  )

  const files = stdout
    .split('\0')
    .filter((file) => file && !/[\r\n]/.test(file))

  return { files: files.slice(0, 30000), truncated: files.length > 30000 }
}

const check = z.object({
  name: z.string().optional(),
  context: z.string().optional(),
  conclusion: z.string().nullish(),
  state: z.string().nullish(),
  status: z.string().nullish(),
})

const pull = z.object({
  number: z.number().int().positive(),
  url: z.string().url(),
  headRefOid: z.string(),
  state: z.string(),
  statusCheckRollup: z.array(check).nullish(),
})

/** 仅在所有者点查询时调用已登录的 GitHub CLI。固定到登记仓库 origin 和内核记录的执行分支。 */
export const pullStatus = async (store: WorkspaceStore, id: string) => {
  const run = store.get('runs', id, runSchema)
  const cwd = projectDirectory(store, run.projectId)
  if (!run.executionBranch) throw new Error('MERGE_NOTHING')
  const options = { cwd, timeout: 15000, maxBuffer: 2000000, windowsHide: true }
  const origin = await execute('git', ['remote', 'get-url', 'origin'], options)

  const repo =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
      origin.stdout.trim(),
    )?.[1]

  if (!repo) throw new Error('GITHUB_REMOTE_REQUIRED')

  const { stdout } = await execute(
    'gh',
    [
      'pr',
      'list',
      '--repo',
      repo,
      '--head',
      run.executionBranch,
      '--state',
      'all',
      '--limit',
      '1',
      '--json',
      'number,url,state,headRefOid,statusCheckRollup',
    ],
    {
      ...options,
      env: {
        ...process.env,
        GH_PROMPT_DISABLED: '1',
        GH_HOST: 'github.com',
        GH_NO_UPDATE_NOTIFIER: '1',
      },
    },
  )

  const [pr] = z.array(pull).parse(JSON.parse(stdout))
  if (!pr) return null
  return {
    number: pr.number,
    url: pr.url,
    state: pr.state,
    head: pr.headRefOid,
    checks: (pr.statusCheckRollup ?? []).map((item) => ({
      name: item.name || item.context || 'CI',
      state: item.conclusion || item.state || item.status || 'UNKNOWN',
    })),
  }
}
