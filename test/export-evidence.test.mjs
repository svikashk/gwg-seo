import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { parse } from 'csv-parse/sync'
import { parseHTML } from 'linkedom'
import {
  briefReport,
  importSearchCsv,
  LocalStore,
  renderReport,
  report,
} from '../dist/index.js'

const exec = promisify(execFile)
const cli = new URL('../dist/cli.js', import.meta.url).pathname
const sheet = (s) => parse(s, { columns: true })
async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'gwg-evidence-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const root = join(cwd, 'data')
  const store = new LocalStore(root)
  const run = (...args) =>
    exec(process.execPath, [cli, ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GWG_SEO_HOME: root,
        GWG_SEO_TELEMETRY: '0',
      },
    })
  return { cwd, store, run }
}
const finding = {
  code: 'title',
  severity: 'review',
  observation: '<img src=bad> ![tracker](https://example.com/) | `test`',
  url: 'https://example.com/',
  verify: 'Inspect source.',
}
const partial = () =>
  report(
    'search.overview',
    {
      site: 'sc-domain:example.com',
      startDate: '2026-12-01',
      endDate: '2026-12-07',
      summary: 'Only five dates returned.\nCheck the two missing dates.',
      totals: { clicks: 0, change: null },
      rows: [
        {
          page: '/one',
          count: 0,
          change: null,
          'a/b~': false,
          query: '\u200b=1+1',
          optional: '',
        },
      ],
      previous: [],
      other: {},
    },
    ['Incomplete date range.'],
    [finding],
    ['Matched pages only.'],
  )
test('evidence CSV separates missing, empty and measured zero with addressable observations, limits and notes', () => {
  const r = partial()
  const items = sheet(renderReport(r, 'evidence-csv'))
  assert.ok(
    items.every(
      (row) =>
        row.reportId === r.id &&
        row.generatedAt === r.generatedAt &&
        row.coverage === 'partial',
    ),
  )
  const at = (path) => items.find((item) => item.path === path)
  assert.equal(at('/coverage/reasons/0').kind, 'limit')
  assert.equal(at('/coverage/reasons/1').kind, 'method')
  assert.equal(at('/findings/0/observation').value, finding.observation)
  assert.equal(at('/data/rows/0/count').value, '0')
  assert.equal(at('/data/rows/0/change').valueType, 'null')
  assert.equal(at('/data/rows/0/a~1b~0').valueType, 'boolean')
  assert.equal(at('/data/rows/0/optional').valueType, 'string')
  assert.equal(at('/data/previous').value, '[]')
  assert.equal(at('/data/other').value, '{}')
  assert.equal(at('/data/previous/0'), undefined)
  assert.equal(at('/data/rows/0/query').value, "'\u200b=1+1")
  assert.equal(sheet(renderReport(r, 'csv'))[0].query, "'\u200b=1+1")
  const empty = report('index.inspect', {}, ['No response.'])
  empty.coverage.status = 'unavailable'
  assert.ok(
    sheet(renderReport(empty, 'evidence-csv')).every(
      (row) => row.coverage === 'unavailable',
    ),
  )
})
test('primary CSV includes the top action and ignores non-CSV prose even when it contains commas', () => {
  const r = report('issues.next', {
    today: { rank: 1, id: 'pricing' },
    alternates: [{ rank: 2, id: 'guide' }],
    rendered: 'Review this, then check again.\n| id |',
  })
  assert.deepEqual(
    sheet(renderReport(r, 'csv')).map((row) => row.id),
    ['pricing', 'guide'],
  )
  r.data.alternates = []
  assert.equal(sheet(renderReport(r, 'csv'))[0].id, 'pricing')
  r.data.rendered = 'rank,id,score\n1,=SUM(A1),-1.5'
  assert.deepEqual(sheet(renderReport(r, 'csv')), [
    { rank: '1', id: "'=SUM(A1)", score: '-1.5' },
  ])
  r.data.renderedFormat = 'markdown'
  assert.equal(sheet(renderReport(r, 'csv'))[0].id, 'pricing')
  const progress = report('reporting.progress', {
    activity: [{ id: 'old' }],
    next: [{ id: 'pricing' }],
  })
  assert.equal(sheet(renderReport(progress, 'csv'))[0].id, 'pricing')
  const cv = report('analytics.conversions', {
    summaryOnly: true,
    rows: [],
    events: [{ id: 'all' }],
    byChannel: [{ channel: 'organic', count: 0 }],
  })
  assert.equal(sheet(renderReport(cv, 'csv'))[0].count, '0')
})
test('the readable view leads with limits, restores verification instructions and indicates how much of a table is shown', () => {
  const r = partial()
  const row = r.data.rows[0]
  r.data.rows = Array.from({ length: 13 }, (_, i) => ({
    ...row,
    page: '/test-' + i,
  }))
  const markdown = renderReport(r, 'markdown')
  assert.match(
    markdown,
    /Coverage limits.*Method notes.*Check the two missing dates.*Verify: Inspect source.*10 of 13 rows/s,
  )
  assert.doesNotMatch(
    markdown.split('## Full report')[0],
    /!\[tracker\]|<img src=bad>/,
  )
  assert.deepEqual(JSON.parse(markdown.split('`'.repeat(6))[1].slice(4)), r)
  const { document } = parseHTML(renderReport(r, 'html'))
  assert.equal(document.querySelectorAll('img,script,a').length, 0)
  assert.match(document.querySelector('caption').textContent, /10 of 13/)
  assert.equal(document.querySelectorAll('tbody tr').length, 10)
  assert.match(document.querySelector('tbody').textContent, /Unknown/)
  assert.match(document.body.textContent, /Verify: Inspect source/)
  assert.deepEqual(
    JSON.parse(document.querySelector('pre').textContent),
    r.data,
  )
})
test('evidence and sparse table expansion fail explicitly without silently dropping rows', () => {
  assert.throws(
    () =>
      renderReport(
        report('x', {
          rows: Array.from({ length: 1500 }, (_, i) => ({ [i]: 0 })),
        }),
        'csv',
      ),
    { code: 'OUTPUT_LIMIT' },
  )
  assert.throws(
    () =>
      renderReport(
        report('x', {
          rows: [
            { text: 'a'.repeat(1_000_000) },
            { text: 'b'.repeat(1_000_000) },
          ],
        }),
        'evidence-csv',
      ),
    { code: 'OUTPUT_LIMIT' },
  )
})
test('CLI compact JSON, Node and on-disk full report agree without repeating a read', async (t) => {
  const { cwd, run, store } = await fixture(t)
  const original = partial()
  const id = await store.save(original)
  const show = (...args) => run('snapshots', 'show', id, ...args)
  const result = await show('--view', 'brief', '--save')
  assert.deepEqual(JSON.parse(result.stdout), briefReport(original))
  const saved = result.stderr.match(/Saved (snapshot-[\w-]+)/)[1]
  assert.deepEqual(await store.read(saved), original)
  const table = await show('--format', 'csv')
  assert.match(table.stderr, /Coverage: partial.*evidence-csv/)
  assert.equal(table.stdout.trim(), renderReport(original, 'csv'))
  const file = join(cwd, 'review.csv')
  await show('--format', 'evidence-csv', '--output', file)
  assert.equal(
    await readFile(file, 'utf8'),
    renderReport(original, 'evidence-csv') + '\n',
  )
  assert.equal((await stat(file)).mode & 0o077, 0)
  await assert.rejects(
    show('--save', '--output', file),
    (e) => JSON.parse(e.stderr).error.code === 'OUTPUT_EXISTS',
  )
  await assert.rejects(
    show('--save', '--output', 'missing/review.csv'),
    (e) => JSON.parse(e.stderr).error.code === 'OUTPUT_PATH',
  )
  await assert.rejects(
    show('--view', 'brief', '--format', 'csv'),
    (e) => JSON.parse(e.stderr).error.code === 'VIEW',
  )
  assert.equal((await store.ids('snapshot-')).length, 2)
})
test('CSV imports keep provenance and refuse malformed count syntax instead of making up zeros', async (t) => {
  const { cwd } = await fixture(t)
  const path = join(cwd, 'data.csv')
  const read = async (row) => {
    await writeFile(path, 'Top queries,Clicks,Impressions,CTR,Position\n' + row)
    return importSearchCsv(path, {
      site: 'sc-domain:example.com',
      startDate: '2026-01-01',
      endDate: '2026-01-31',
    })
  }
  assert.equal((await read('')).coverage.status, 'unavailable')
  for (const row of [
    'a,0,20,%,5',
    'a,0,20,"1,2%",5',
    'a,0x10,20,80%,3',
    'a,2.5,100,2.5%,2',
    'a,0,9007199254740993,0%,5',
    'a,1,10,10%,,',
  ]) {
    await assert.rejects(read(row))
  }
  await assert.rejects(read(' ,0,4,0%,1'), { code: 'CSV_ROW' })
  const r = await read('"my, query",5,"1,000",0.5%,3.2')
  assert.equal(r.data.rows[0].ctr, 0.005)
  assert.equal(r.data.rows[0].impressions, 1000)
  assert.equal(r.coverage.status, 'partial')
  assert.ok(r.coverage.notes.length)
})
test('CLI discovery matches the library without reading credentials or the whole catalog', async (t) => {
  const { run } = await fixture(t)
  const { discoverReports, listReports } = await import('../dist/index.js')
  const query = 'GA4 analytics.conversions'
  const results = await run(
    'reports',
    'list',
    '--query',
    query,
    '--view',
    'brief',
  )
  assert.equal(results.stderr, '')
  assert.deepEqual(
    JSON.parse(results.stdout),
    discoverReports({ query, view: 'brief' }),
  )
  assert.deepEqual(discoverReports(), listReports())
  assert.deepEqual(discoverReports({ query: 'no.match.here' }), [])
  assert.equal(discoverReports({ query }).length, 1)
  assert.equal(JSON.parse(results.stdout)[0].description, undefined)
  await assert.rejects(
    run('reports', 'list', '--query', 'a'.repeat(161)),
    (e) => JSON.parse(e.stderr).error.code === 'INVALID_INPUT',
  )
})
