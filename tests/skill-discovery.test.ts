import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { SkillFetch } from '../src/kernel/skill-download.js'
import {
  skillLocationSchema,
  skillSearchResultSchema,
} from '../src/kernel/skill-discovery-contracts.js'
import { localKernelFixture } from './helpers/local-kernel-fixture.js'
import {
  skillFixtureFetch,
  skillFixtureFiles,
} from './helpers/skill-fixture.js'

const commit = 'c'.repeat(40)
const repository = 'https://github.com/example/skills'

/** 合成目录与 Git 引用；其余地址沿用技能下载夹具，并记录实际请求。 */
const discoveryFetch = (options: {
  requests: string[]
  search?: unknown
  files?: Record<string, string>
}): SkillFetch => {
  const files = skillFixtureFetch(options.files ? { files: options.files } : {})

  return async (url, init) => {
    const target = String(url)
    options.requests.push(target)
    if (target.startsWith('https://skills.sh/'))
      return new Response(JSON.stringify(options.search))
    if (target.startsWith('https://github.com/'))
      return new Response(
        `001e# service=git-upload-pack\n00000155${commit} HEAD\0caps\n`,
      )
    return files(url, init)
  }
}

const withKernel = async (
  skillFetch: SkillFetch,
  run: (
    fixture: Awaited<ReturnType<typeof localKernelFixture>>,
  ) => Promise<void>,
) => {
  const fixture = await localKernelFixture(
    () => Promise.reject(new Error('不应执行 CLI')),
    { skillFetch },
  )

  try {
    await run(fixture)
  } finally {
    await fixture.cleanup()
  }
}

type Fixture = Awaited<ReturnType<typeof localKernelFixture>>

const request = (kernel: Fixture['kernel'], method: string, input: unknown) =>
  kernel.dispatch({
    protocolVersion: 1,
    requestId: randomUUID(),
    method,
    input,
  })

const locate = (kernel: Fixture['kernel']) =>
  request(kernel, 'workspace.skillLocate', { repository, name: 'test-skill' })

test('搜索只返回可安装的公共仓库条目，并说明略去的数量', async () => {
  const requests: string[] = []

  const search = {
    skills: [
      { source: 'example/skills', skillId: 'test-skill', installs: 12 },
      { source: 'docs.example.com', skillId: 'site-skill', installs: 5 },
      { source: 'example/skills', skillId: 'react:components', installs: 3 },
    ],
  }

  await withKernel(discoveryFetch({ requests, search }), async (fixture) => {
    const response = await request(fixture.kernel, 'workspace.skillSearch', {
      query: ' a&limit=9 ',
    })

    assert.ok(response.status !== 'rejected')
    assert.deepEqual(skillSearchResultSchema.parse(response.result), {
      skills: [{ repository, name: 'test-skill', installs: 12 }],
      omitted: 2,
    })
    assert.deepEqual(requests, [
      'https://skills.sh/api/search?q=a%26limit%3D9&limit=100',
    ])
    assert.equal((await fixture.snapshot()).skillSources.length, 0)
  })
})

test('省略关键词时读取实时热门榜，过短的关键词不发出请求', async () => {
  const requests: string[] = []

  const search = {
    skills: [{ source: 'example/skills', skillId: 'test-skill', installs: 12 }],
    total: 9000,
    hasMore: true,
  }

  await withKernel(discoveryFetch({ requests, search }), async ({ kernel }) => {
    const popular = await request(kernel, 'workspace.skillSearch', {})
    assert.ok(popular.status !== 'rejected')
    assert.deepEqual(skillSearchResultSchema.parse(popular.result), {
      skills: [{ repository, name: 'test-skill', installs: 12 }],
      omitted: 0,
    })
    const short = await request(kernel, 'workspace.skillSearch', { query: 'a' })
    assert.equal(short.status, 'rejected')
    assert.deepEqual(requests, ['https://skills.sh/api/skills/all-time/0'])
  })
})

test('目录返回无法识别的内容时报告失败，不当作没有结果', async () => {
  await withKernel(
    discoveryFetch({ requests: [], search: { error: 'changed' } }),
    async ({ kernel }) => {
      const response = await request(kernel, 'workspace.skillSearch', {
        query: 'pdf',
      })

      assert.ok(response.status === 'rejected')
      assert.equal(response.error.code, 'SKILL_SEARCH_FAILED')
    },
  )
})

test('定位到固定提交，优先公开目录与就近许可证，随后下载复用同一份清单', async () => {
  const requests: string[] = []

  const files = {
    ...skillFixtureFiles,
    '.claude/skills/test-skill/SKILL.md': 'copy',
    'skills/test-skill/LICENSE.txt': 'MIT License for this skill\n',
  }

  await withKernel(discoveryFetch({ requests, files }), async (fixture) => {
    const response = await locate(fixture.kernel)
    assert.ok(response.status !== 'rejected')
    const location = skillLocationSchema.parse(response.result)
    assert.deepEqual(location, {
      commit,
      directory: 'skills/test-skill',
      licensePath: 'skills/test-skill/LICENSE.txt',
    })

    const sourceId = await fixture.command({
      type: 'skill.source.save',
      expectedVersion: 0,
      name: 'example/skills',
      repository,
      commit,
    })

    await fixture.command({
      type: 'skill.import',
      sourceId,
      sourceVersion: 1,
      directory: location.directory,
      licensePath: location.licensePath,
    })
    for (let count = 0; count < 100; count++) {
      const item = (await fixture.snapshot()).skillImports[0]
      if (item?.state === 'preview_ready') break
      assert.notEqual(item?.state, 'failed', item?.failureCode ?? '')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(
      (await fixture.snapshot()).skillImports[0]?.state,
      'preview_ready',
    )
    assert.equal(
      requests.filter((url) => url.startsWith('https://api.github.com/'))
        .length,
      1,
    )
  })
})

test('没有同名目录或许可证时拒绝定位，不登记来源', async () => {
  const { LICENSE: _license, ...unlicensed } = skillFixtureFiles

  const cases = [
    { files: { LICENSE: 'MIT' }, code: 'SKILL_NOT_LOCATED' },
    { files: unlicensed, code: 'SKILL_LICENSE_MISSING' },
  ]

  for (const { files, code } of cases)
    await withKernel(
      discoveryFetch({ requests: [], files }),
      async (fixture) => {
        const response = await locate(fixture.kernel)
        assert.ok(response.status === 'rejected')
        assert.equal(response.error.code, code)
        assert.equal((await fixture.snapshot()).skillSources.length, 0)
      },
    )
})
