import type { CliRunResult } from '../cli/types.js'
import { RequestProblem, SPEC_TOOL } from '../domain/run-tools.js'
import { specRequestSchema, type SpecPayload } from '../domain/spec-request.js'
import type { Run } from './business-contracts.js'
import { publishHumanRequest } from './human-pause.js'
import {
  continueRun,
  lastCall,
  requestedTool,
  segmentSession,
} from './run-continuation.js'
import { readSpecDocuments } from './spec-documents.js'
import type { WorkspaceStore } from './workspace-store.js'

/**
 * 负责产品方案的角色每次执行都要提交方案，与 Agent-Team 一致。漏交或不合规时
 * 带着原因回到同一会话纠正一次，仍不合规才算失败；不展示没有核对过的方案。
 */
export const pauseForSpec = (input: {
  store: WorkspaceStore
  run: Run
  result: CliRunResult
}): boolean => {
  const { store, run, result } = input
  if (run.status === 'stopping' || !run.appTools?.includes(SPEC_TOOL))
    return false

  const call =
    requestedTool(run, result, SPEC_TOOL) ??
    lastCall(result.rejectedToolCalls, SPEC_TOOL)

  // 主理人可以把方案交给成员写，自己这一轮不必提交。
  if (!call && mayOmitSpec(run, result)) return false
  const session = segmentSession(store, run, result)
  const submission = inspectSubmission(run, call)
  if ('payload' in submission) {
    store.transaction(() =>
      publishHumanRequest({
        store,
        run: { ...run, specCorrected: false },
        session,
        payload: submission.payload,
      }),
    )
    return true
  }
  if (run.specCorrected)
    throw new Error(
      call ? 'SPEC_SUBMISSION_INVALID' : 'SPEC_SUBMISSION_MISSING',
    )
  store.transaction(() =>
    continueRun({
      store,
      run,
      session,
      prompt: submission.correction,
      changes: { specCorrected: true },
    }),
  )
  return true
}

const mayOmitSpec = (run: Run, result: CliRunResult): boolean =>
  run.teamRound !== undefined || !!result.incomplete

const inspectSubmission = (
  run: Run,
  call: { input: unknown } | undefined,
): { payload: SpecPayload } | { correction: string } => {
  if (!call) return { correction: missingPrompt }
  try {
    const parsed = specRequestSchema.safeParse(call.input)
    if (!parsed.success)
      throw new RequestProblem(
        parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '参数'}：${issue.message}`)
          .join('；'),
      )
    return {
      payload: {
        kind: 'spec',
        ...parsed.data,
        ...readSpecDocuments(run.workDirectory, parsed.data),
      },
    }
  } catch (error) {
    if (!(error instanceof RequestProblem)) throw error
    return { correction: rejectedPrompt(error.message) }
  }
}

const missingPrompt = [
  '上一轮整理了产品方案，但没有提交给用户确认。',
  '请沿用已经写好的方案，立即用 request_spec_approval 提交（没有该工具时按结构化输出协议提交 kind=spec），不要只在回复里写出路径。',
  'specPath 填已存在的 Spec 文件，ticketsPath 填包含独立任务 .md 文件的目录；还没写入文件的请先写入。',
  '提交后立即结束本轮。',
].join('\n')

const rejectedPrompt = (reason: string): string =>
  [
    '上一轮提交的产品方案没有通过核对，尚未展示给用户。',
    reason,
    '请检查工作目录里的真实文件，补写缺失的产物或改正路径，然后重新提交。提交后立即结束本轮，不要实现代码。',
  ].join('\n')
