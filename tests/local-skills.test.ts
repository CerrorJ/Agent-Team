import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { scanLocalSkills } from '../src/kernel/local-skills.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'

test('本机技能只盘点用户目录，允许指向已知技能目录的安装链接', async () => {
  const temporary = ownedTempDirectory('linepin-local-skills-')
  const home = temporary.directory
  const claude = join(home, '.claude', 'skills')
  const shared = join(home, '.agents', 'skills', 'review-skill')
  const external = join(home, 'external')

  try {
    for (const directory of [claude, shared, external])
      await mkdir(directory, { recursive: true })
    await writeFile(
      join(shared, 'SKILL.md'),
      '---\nname: review-skill\ndescription: Review changes.\nmetadata:\n  version: "1.2.3"\n---\nPrivate instructions.',
    )
    await writeFile(
      join(external, 'SKILL.md'),
      'Outside the configured directories',
    )
    await symlink(shared, join(claude, 'review-link'), 'junction')
    await symlink(external, join(claude, 'outside'), 'junction')

    assert.deepEqual(await scanLocalSkills(home, {}), [
      {
        sources: ['agents', 'claude'],
        declaredVersion: '1.2.3',
        name: 'review-skill',
        description: 'Review changes.',
      },
    ])
  } finally {
    temporary.remove()
  }
})

test('同名技能按完整文件核对副本，附带脚本不同则分别显示', async () => {
  const temporary = ownedTempDirectory('linepin-copied-skills-')
  const home = temporary.directory

  try {
    for (const folder of ['.agents', '.codex', '.claude']) {
      const skill = join(home, folder, 'skills', 'review-skill')
      const scripts = join(skill, 'scripts')

      await mkdir(scripts, { recursive: true })
      await writeFile(
        join(skill, 'SKILL.md'),
        '---\nname: review-skill\ndescription: Review changes.\n---\nReview the patch.',
      )
      await writeFile(
        join(scripts, 'review.sh'),
        folder === '.claude' ? 'echo improved' : 'echo review',
      )
    }

    assert.deepEqual(await scanLocalSkills(home, {}), [
      {
        name: 'review-skill',
        description: 'Review changes.',
        sources: ['agents', 'codex'],
      },
      {
        name: 'review-skill',
        description: 'Review changes.',
        sources: ['claude'],
      },
    ])
  } finally {
    temporary.remove()
  }
})
