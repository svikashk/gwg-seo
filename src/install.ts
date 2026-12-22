import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GwgError } from './model.js'

export function mcpConfig() {
  return {
    mcpServers: {
      'gwg-seo': {
        command: process.execPath,
        args: [
          fileURLToPath(new URL('./cli.js', import.meta.url)),
          'mcp',
          'serve',
        ],
      },
    },
  }
}
// The installer copies only the skill's guides and their linked references.
// Never derive filesystem paths from Markdown supplied at runtime.
const skillGuides = [
  'commercial-priority.md',
  'buyer-test.md',
  'competitive-research.md',
  'conversions.md',
  'crm.md',
  'investment.md',
  'organic-checkpoints.md',
  'outcomes.md',
  'priority-scope.md',
  'project-safety.md',
  'scheduled-evidence.md',
]

export async function installSkill(parent: string) {
  const root = resolve(parent)
  await mkdir(root, { recursive: true })
  const target = join(root, 'gwg-seo')
  try {
    await mkdir(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new GwgError(
        'SKILL_EXISTS',
        'The gwg-seo skill directory already exists. Review it before replacing it.',
      )
    throw error
  }
  if ((await lstat(target)).isSymbolicLink())
    throw new GwgError(
      'SKILL_PATH',
      'Skill destination must not be a symbolic link.',
    )
  // Publish the entry point last so agents never see an incomplete guide set.
  const docs = join(target, 'docs')
  await mkdir(docs)
  for (const guide of skillGuides) {
    await copyFile(
      fileURLToPath(new URL(`../docs/${guide}`, import.meta.url)),
      join(docs, guide),
      constants.COPYFILE_EXCL,
    )
  }
  await copyFile(
    fileURLToPath(new URL('../skills/gwg-seo/SKILL.md', import.meta.url)),
    join(target, 'SKILL.md'),
    constants.COPYFILE_EXCL,
  )
  return { installed: target }
}
export async function packageVersion() {
  return (
    JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string }
  ).version
}
