import { reportToolLoad, querySchedule } from './schedule-query-client.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { DISPATCH_TOOL, teamDispatchSchema } from '../domain/team-dispatch.js'
import { ClarificationRequestSchema } from '../core/clarification.js'
import { ApprovalRequestSchema } from '../core/approval.js'
import {
  RequestProblem,
  SCHEDULE_TOOL,
  SPEC_TOOL,
} from '../domain/run-tools.js'
import {
  parseScheduleRequest,
  scheduleToolDescription,
  scheduleToolInputSchema,
} from '../domain/schedule-request.js'
import {
  specRequestSchema,
  specToolDescription,
  type SpecRequest,
} from '../domain/spec-request.js'
import { readSpecDocuments } from './spec-documents.js'

// 独立受信服务不读 .env、不访问业务数据库、不执行请求中的操作。
// 回执仅要求当前轮次收束；只有 Runner 取得进程结束证据后，内核才发布可处理请求。
const server = new McpServer({ name: 'agent-team-human', version: '0.4.0' })

// 仅按本段生成的回执识别成功；权限拒绝、参数错误和普通文本没有标识。
const success = (text: string) =>
  process.env.WEFTPILOT_RECEIPT
    ? text + '\n' + process.env.WEFTPILOT_RECEIPT
    : text

const acknowledge = async () => ({
  content: [
    {
      type: 'text' as const,
      text: success(
        '人工请求已交给宿主。立即结束本轮，不要自行回答、批准或执行待批准操作，等待所有者决定。',
      ),
    },
  ],
})

/**
 * 三个工具只回执，不修改数据也不访问外部。桌面以 approval_policy="never" 运行 Codex，
 * 缺少这两项声明的 MCP 工具会被 CLI 直接拒绝（codex-cli 0.175.0 实测），请求无法成功完成。
 * 不声明 readOnlyHint：它不是放行所必需的，且可能让 CLI 把人工请求与其他调用并行执行。
 */
const annotations = { destructiveHint: false, openWorldHint: false }

server.registerTool(
  'request_clarification',
  {
    annotations,
    description:
      '存在必须由所有者回答的问题时提交。答案由所有者提供，调用后立即停止当前工作。',
    inputSchema: ClarificationRequestSchema,
  },
  acknowledge,
)
server.registerTool(
  'request_approval',
  {
    annotations,
    description:
      '提交当前单次操作的目的、影响和回退方式，等待所有者决定；不得先执行或扩展成其他操作的授权。',
    inputSchema: ApprovalRequestSchema,
  },
  acknowledge,
)
server.registerTool(
  'request_plan_review',
  {
    annotations,
    description: '提交本次任务的完整方案摘要，等待所有者确认，调用后停止实现。',
    inputSchema: z
      .object({
        title: z.string().trim().min(1).max(200),
        summary: z.string().trim().min(1).max(20_000),
      })
      .strict(),
  },
  acknowledge,
)
if (process.argv.includes('--team-lead'))
  server.registerTool(
    DISPATCH_TOOL,
    {
      annotations,
      description:
        '把一件事交给一位团队成员。调用后立即停止当前工作，成员完成后系统会把结果交回给你继续。',
      inputSchema: teamDispatchSchema,
    },
    async () => ({
      content: [
        {
          type: 'text' as const,
          text: success(
            '派活已交给宿主。立即结束本轮，等待成员结果交回，不要自己代做这部分工作。',
          ),
        },
      ],
    }),
  )

const offers = (tool: string): boolean =>
  process.argv.includes(`--tool=${tool}`)

/** 参数在工具内先核对一遍，模型可以当场改正；是否生效仍以内核的核对为准。 */
const submit = (check: () => string | undefined, accepted: string) => {
  const problem = check()
  return {
    content: [{ type: 'text' as const, text: problem ?? success(accepted) }],
    ...(problem ? { isError: true } : {}),
  }
}

const endpoint = process.env.WEFTPILOT_QUERY
if (offers(SCHEDULE_TOOL) && endpoint)
  server.registerTool(
    'schedule_query',
    {
      annotations: { ...annotations, readOnlyHint: true },
      description:
        '仅查询本项目定时任务列表或最近运行记录，立即返回，可继续工作。仅在计划或执行状态变化后重新查询。变更计划仍使用 schedule_manage。',
      inputSchema: z
        .object({
          action: z.enum(['list', 'logs']),
          id: z.string().uuid().optional(),
        })
        .strict(),
    },
    async (input) => {
      try {
        const text = await querySchedule(
          endpoint,
          input.action === 'list'
            ? { action: 'list' }
            : { action: 'logs', id: input.id },
        )

        return { content: [{ type: 'text' as const, text }] }
      } catch {
        return {
          content: [
            {
              type: 'text' as const,
              text: '无法读取，核对计划 ID 或改用 schedule_manage。',
            },
          ],
          isError: true,
        }
      }
    },
  )
if (offers(SCHEDULE_TOOL))
  server.registerTool(
    SCHEDULE_TOOL,
    {
      annotations,
      description: scheduleToolDescription,
      inputSchema: scheduleToolInputSchema,
    },
    async (input) =>
      submit(() => {
        const parsed = parseScheduleRequest(input)
        return 'problem' in parsed ? parsed.problem : undefined
      }, '请求已交给宿主处理。立即结束本轮，等待处理结果，不要声称已经生效。'),
  )

if (offers(SPEC_TOOL))
  server.registerTool(
    SPEC_TOOL,
    {
      annotations,
      description: specToolDescription,
      inputSchema: specRequestSchema,
    },
    async (input) =>
      submit(
        () => specProblem(input),
        '产品方案已交给宿主。立即结束本轮，等待用户确认，不要实现代码。',
      ),
  )

/** CLI 以执行目录启动本服务，因此当前目录就是工作目录。 */
const specProblem = (request: SpecRequest): string | undefined => {
  try {
    readSpecDocuments(process.cwd(), request)
    return undefined
  } catch (error) {
    return error instanceof RequestProblem
      ? error.message
      : '无法读取方案文件，请检查路径后重新提交'
  }
}

await server.connect(new StdioServerTransport())

// 子进程启动到内核工具注册完成的实际时长，不包含模型等待或其他第三方服务。
const timing = process.env.WEFTPILOT_TOOL_TIMING
if (timing)
  void reportToolLoad(timing, Math.round(process.uptime() * 1000)).catch(
    () => undefined,
  )
