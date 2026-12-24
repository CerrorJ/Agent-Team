import { formatLocalDateTime } from '../core/local-time.js'
import { SCHEDULE_TOOL, SPEC_TOOL, type RunTool } from '../domain/run-tools.js'
import type { Run, Task } from './business-contracts.js'
import { SkillStore } from './skill-store.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 与 Agent-Team 相同：装有这两个技能之一的角色负责产品方案。 */
const specSkills = ['to-spec', 'to-tickets']

/** 团队成员只处理交办内容，定时任务由主理人或单人对话管理。 */
export const captureRunTools = (
  store: WorkspaceStore,
  task: Task,
  role: Run['roleSnapshot'],
): Pick<Run, 'appTools'> => {
  const appTools: RunTool[] = [
    ...(task.dispatch ? [] : [SCHEDULE_TOOL]),
    ...(ownsSpecs(store, role) ? [SPEC_TOOL] : []),
  ]

  return appTools.length ? { appTools } : {}
}

/** 只读角色写不出方案文件，不能要求它提交。 */
const ownsSpecs = (store: WorkspaceStore, role: Run['roleSnapshot']): boolean =>
  role.permission === 'workspace-write' &&
  new SkillStore(store)
    .resolve(role.skills, false)
    .some((skill) => specSkills.includes(skill.name))

/** 相对时间要靠当前时刻换算；方案规则每段重申，避免只在回复里罗列路径。 */
export const runToolContext = (run: Run, now = new Date()): string =>
  [
    run.roleSnapshot.permission === 'workspace-write'
      ? `\n${commandPolicy(run)}`
      : '',
    run.appTools?.includes(SCHEDULE_TOOL)
      ? `\n当前时间：${formatLocalDateTime(now)}（时区 ${localTimezone()}）。`
      : '',
    run.appTools?.includes(SPEC_TOOL) ? `\n${specPolicy}` : '',
  ].join('')

/** 命令以用户的账号权限运行、没有系统级拦截，边界每段重申；前台与审批规则取自 Agent-Team。 */
const commandPolicy = (run: Run): string =>
  [
    '命令执行规则（必须遵守）：',
    '- 所有命令与测试必须在前台同步运行并等待退出，严禁用 &、nohup、disown 或 run_in_background 派发到后台。',
    '- 重启服务、删除工作目录以外的文件、修改生产配置、数据库写操作、推送代码或对外发布等可能影响服务与数据安全的操作，必须先提交单次操作审批，获批后才能执行；用户在本次对话中已明确要求的那一步除外。',
    ...(run.workspaceMode === 'shared'
      ? []
      : [
          '- 当前目录是本次对话专用的 Git 工作树：不要切换或删除当前分支，也不要改动用户的主工作目录。',
        ]),
    ...(run.roleSnapshot.cli === 'claude' &&
    (run.roleSnapshot.modelProfileSnapshot?.provider ?? 'cli-managed') !==
      'cli-managed'
      ? ['- 工作目录中有 CLAUDE.md 时，先阅读并遵守其中的项目约定。']
      : []),
  ].join('\n')

const localTimezone = (): string =>
  Intl.DateTimeFormat().resolvedOptions().timeZone

const specPolicy = [
  '产品方案交付规则（必须遵守）：',
  '- 方案写入当前工作目录：一份 Spec Markdown 文件，以及一个实现任务目录，目录里每个任务各一个 .md 文件。',
  '- 写好后必须用 request_spec_approval 提交（没有该工具时按结构化输出协议提交 kind=spec），只在回复里罗列路径不算提交。',
  '- 需求还不清楚时先澄清；提交后停止本轮，等待用户确认，不要实现代码。',
].join('\n')
