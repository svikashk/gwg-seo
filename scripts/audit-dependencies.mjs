// npm audit, with one narrow exception that is re-proved on every run.
//
// linkedom pins htmlparser2 10, which pins domutils 3. No patched domutils 3
// exists. linkedom takes only `Parser` from htmlparser2, and Parser never calls
// domutils, so the flagged functions are loaded but unreachable. Selectors use
// a separate, patched domutils 4 through css-select. An npm override would only
// change this checkout, not what people install, so the exception is explicit.
// This fails on any other advisory, location or import, and once it is unneeded.
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ACCEPTED = {
  path: 'node_modules/htmlparser2/node_modules/domutils',
  dependents: ['htmlparser2', 'linkedom'],
  advisories: [
    'GHSA-42h4-gpjh-8xhf',
    'GHSA-qx47-vpjg-465w',
    'GHSA-f3vc-4w2g-4762',
    'GHSA-5pwf-qwq7-cwxj',
    'GHSA-pvqx-4ghw-x6gp',
    'GHSA-67qx-9g9r-35qr',
  ],
}

/** Problems in an `npm audit --json` report that the exception does not cover. */
export function unaccepted(report) {
  if (!report?.vulnerabilities) return ['npm audit returned no result']
  const problems = []
  for (const [name, item] of Object.entries(report.vulnerabilities)) {
    if (name === 'domutils') {
      for (const node of item.nodes)
        if (node !== ACCEPTED.path) problems.push(`domutils at ${node}`)
      for (const via of item.via) {
        const id = typeof via === 'string' ? via : via.url.split('/').pop()
        if (!ACCEPTED.advisories.includes(id)) problems.push(`domutils: ${id}`)
      }
    } else if (
      !ACCEPTED.dependents.includes(name) ||
      item.via.some((via) => !['domutils', 'htmlparser2'].includes(via))
    )
      problems.push(
        `${name}: ${item.via.map((via) => (typeof via === 'string' ? via : via.url)).join(', ')}`,
      )
  }
  if (!report.vulnerabilities.domutils)
    problems.push('the domutils exception is no longer needed: remove it')
  return problems
}

/** Uses of htmlparser2 in linkedom other than its Parser. */
export function unexpectedUses(source) {
  if (!source.includes('htmlparser2')) return []
  const rest = source
    .replace("import * as HTMLParser2 from 'htmlparser2';", '')
    .replace('const {Parser} = HTMLParser2;', '')
  return rest.match(/.*(?:htmlparser2|HTMLParser2).*/g) ?? []
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const run = spawnSync('npm', ['audit', '--json'], { encoding: 'utf8' })
  let report
  try {
    report = JSON.parse(run.stdout)
  } catch {
    report = undefined
  }
  const problems = unaccepted(report)
  const root = 'node_modules/linkedom/esm'
  for (const file of readdirSync(root, { recursive: true }))
    if (String(file).endsWith('.js'))
      for (const line of unexpectedUses(
        readFileSync(join(root, String(file)), 'utf8'),
      ))
        problems.push(`linkedom ${file}: ${line.trim()}`)
  if (problems.length) {
    console.error(`Dependency audit failed:\n- ${problems.join('\n- ')}`)
    process.exitCode = 1
  } else
    console.log(
      'Dependency audit passed. One documented exception: unreachable domutils 3 under htmlparser2.',
    )
}
