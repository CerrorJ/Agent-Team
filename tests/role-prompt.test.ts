import assert from 'node:assert/strict'
import { test } from 'node:test'
import { executionPrompt } from '../src/kernel/role-trial-files.js'
import { workspaceFixture } from './helpers/run-fixture.js'

test('旧Run和空要求保持原提示；新要求只读取执行快照，角色试运行仍为受控挑战', () => {
  const { database, run } = workspaceFixture()
  try {
    const original = `职责：${run.roleSnapshot.responsibility}\n任务：${run.goalSnapshot}\n验收条件：${run.acceptanceSnapshot}\n此前退回意见：无`
    assert.equal(executionPrompt(run), original)

    const empty = {
      ...run,
      roleSnapshot: {
        ...run.roleSnapshot,
        inputRequirements: '',
        deliveryRequirements: '',
      },
    }

    assert.equal(executionPrompt(empty), original)

    const configured = {
      ...run,
      roleSnapshot: {
        ...run.roleSnapshot,
        inputRequirements: '已确认的接口',
        deliveryRequirements: '版本化文档',
      },
    }

    const prompt = executionPrompt(configured)
    assert.match(prompt, /输入要求：已确认的接口/)
    assert.match(prompt, /交付要求：版本化文档/)
    assert.equal(executionPrompt(run), original)

    const trial = {
      inputFile: 'challenge.txt',
      outputFile: 'answer.txt',
      challenge: 'secret-challenge',
    }

    const trialPrompt = executionPrompt({ ...configured, trial })
    assert.equal(trialPrompt, executionPrompt({ ...run, trial }))
    assert.doesNotMatch(trialPrompt, /secret-challenge|已确认的接口|版本化文档/)
  } finally {
    database.close()
  }
})

test('新 Run 的退回意见保留原文，但历史审批不能作为本次决定', () => {
  const { database, run } = workspaceFixture()
  try {
    const feedback = '前次飞书审批已确认，同一 Run 续接后缺少文件。'

    const retry = {
      ...run,
      attempt: 2,
      retryOfRunId: run.id,
      feedbackSnapshot: feedback,
    }

    const prompt = executionPrompt(retry)
    assert.match(
      prompt,
      /此前退回意见：前次飞书审批已确认，同一 Run 续接后缺少文件。/,
    )
    assert.match(prompt, /本次是新的 Run，不是此前 Run 的续接/)
    assert.match(prompt, /此前的审批、确认和人工答复仅属于原 Run/)
    assert.match(prompt, /必须为本次 Run 重新请求并等待有效决定/)
    assert.doesNotMatch(executionPrompt(run), /本次是新的 Run/)
  } finally {
    database.close()
  }
})
