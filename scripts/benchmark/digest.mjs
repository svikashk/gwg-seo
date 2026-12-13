import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

// Hash the build before the benchmark attaches its optional browser driver.
export async function buildDigest(folder) {
  const hash = createHash('sha256')
  const files = (await readdir(folder, { recursive: true }))
    .filter((f) => f.endsWith('.js'))
    .sort()
  if (!files.includes('index.js') || !files.includes('cli.js'))
    throw Error(
      'Supply a compiled GWG SEO dist directory containing cli.js and index.js.',
    )
  for (const file of files)
    hash
      .update(file)
      .update('\0')
      .update(await readFile(join(folder, file)))
      .update('\0')
  return hash.digest('hex')
}
