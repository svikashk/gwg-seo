import { readFile, writeFile } from 'node:fs/promises'
import { listReports } from '../dist/index.js'

const file = new URL('../README.md', import.meta.url)
const old = await readFile(file, 'utf8')
const catalog = listReports()
let next = old.replace(
  /(## Implemented reports\n\n)\d+ reports\./,
  (_, header) => `${header + catalog.length} reports.`,
)
for (const [category, title] of Object.entries({
  site: 'Site and crawl',
  index: 'Index (URL Inspection and sitemaps)',
  search: 'Search Console, GA4 and Bing',
  reporting: 'Reporting',
  ai: 'AI visibility',
  keywords: 'Keywords, SERP and backlinks (DataForSEO, Ahrefs and Bing)',
})) {
  const start = next.indexOf(`### ${title} (`)
  const end = next.indexOf('\n\n', next.indexOf('| ID |', start))
  if (start < 0 || end < 0) throw Error(`Table missing ${category}`)
  const rows = catalog.filter((r) => r.category === category)
  const fields = rows.map((r) =>
    [
      `| \`${r.id}\``,
      r.requires.join(', ') || 'none',
      `${r.description.replaceAll('|', '\\|').replaceAll('\n', ' ')} |`,
    ].join(' | '),
  )
  next =
    next.slice(0, start) +
    [
      `### ${title} (${rows.length})`,
      '',
      '| ID | Needs | What it does |',
      '| --- | --- | --- |',
      ...fields,
    ].join('\n') +
    next.slice(end)
}
if (process.argv.includes('--check')) {
  if (next !== old)
    throw Error(
      'Run node scripts/report-readme.mjs to refresh the README from the built catalog.',
    )
} else await writeFile(file, next)
