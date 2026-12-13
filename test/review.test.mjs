import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkRegression, LocalStore, report } from '../dist/index.js'
import { matchSchema } from '../dist/reports/aeo-schema-match.js'
import { parsePage } from '../dist/reports/ai-html.js'

const url = 'https://example.org/pricing'
const finding = {
  code: 'missing-title',
  url,
  severity: 'error',
  observation: 'first',
  verify: 'read the public title',
}
const sample = (items = []) => report('page.audit', { url }, [], items)
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-review-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const home = join(dir, 'store')
  const store = new LocalStore(home)
  await store.putProject({ name: 'demo', url })
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GWG_SEO_HOME: home, DO_NOT_TRACK: '1' },
    })
  return { dir, run, store }
}
test('schema compares prices with visible prices ahead of unrelated model numbers', () => {
  const check = (value) =>
    matchSchema(
      parsePage({
        body: `<html><head><script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'Model 49', offers: { '@type': 'Offer', price: 49, priceCurrency: 'USD' } })}</script></head><body><h1>Model 49</h1><p>${value}</p></body></html>`,
        status: 200,
        url,
        headers: {},
      }),
      new Date(),
    ).findings.some((f) => f.code === 'schema-price-mismatch')
  assert.equal(check('$39'), true)
  assert.equal(check('$49'), false)
  assert.equal(check('EUR 49'), true)
})
test('gate keys errors by URL and code, respects severity and coverage', async (t) => {
  const { run, store } = await setup(t)
  const base = sample([{ ...finding, severity: 'review' }]),
    after = sample([finding])
  const a = await store.save(base),
    b = await store.save(after)
  const result = run('snapshots', 'gate', a, b)
  assert.equal(result.status, 2, result.stderr)
  assert.equal(JSON.parse(result.stdout).newErrors.length, 1)
  assert.equal(
    checkRegression(after, sample([{ ...finding, observation: 'second' }]))
      .exitCode,
    0,
  )
  assert.throws(
    () => checkRegression(after, { ...base, data: { url: `${url}/x` } }),
    { code: 'SCOPE_MISMATCH' },
  )
  base.coverage.status = 'partial'
  assert.equal(checkRegression(base, after, true).exitCode, 3)
  base.coverage.status = 'unavailable'
  assert.equal(checkRegression(base, after).exitCode, 3)
})
test('accepted issue needs exact approval, stale revisions and linked targets fail, edits do not mark deployment', async (t) => {
  const { dir, run, store } = await setup(t)
  const id = 'item',
    key = 'issue-demo-item'
  const issue = {
    project: 'demo',
    id,
    code: 'missing-title',
    url: `${url}?test=private`,
    evidence: { observation: `${url}?test=private` },
    change: 'Add a title',
    verification: 'Inspect the page',
    source: 'site.seo-audit',
    status: 'open',
    lastSeen: '2026-12-13',
  }
  await store.write(key, issue)
  const ticket = run('issue', 'ticket', id, '--project', 'demo')
  assert.equal(ticket.status, 0, ticket.stderr)
  assert.doesNotMatch(ticket.stdout, /private/)
  assert.match(ticket.stdout, /Inspect the page/)
  const file = join(dir, 'page.html')
  await writeFile(file, '<head></head>')
  const edit = (name, approval) =>
    run(
      'issue',
      'edit',
      id,
      '--project',
      'demo',
      '--params',
      JSON.stringify({
        file: name,
        from: '<head>',
        to: '<head><title>Pricing</title>',
      }),
      ...(approval ? ['--approve', approval] : []),
    )
  assert.equal(edit('page.html').status, 1)
  await store.write(key, { ...issue, status: 'accepted' })
  const preview = edit('page.html')
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(await readFile(file, 'utf8'), '<head></head>')
  const { digest } = JSON.parse(preview.stdout)
  for (const name of ['../page.html', 'page.js', 'store/issue-demo-item.json'])
    assert.equal(edit(name).status, 1)
  await symlink(file, join(dir, 'link.html'))
  assert.equal(edit('link.html').status, 1)
  await writeFile(file, '<head></head>\n')
  assert.equal(edit('page.html', digest).status, 1)
  const result = edit('page.html', JSON.parse(edit('page.html').stdout).digest)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).deployed, false)
  assert.equal(
    await readFile(file, 'utf8'),
    '<head><title>Pricing</title></head>\n',
  )
  assert.equal((await store.read(key)).status, 'accepted')
})

test('CDN log imports honor field order, reject malformed records and omit raw identifiers from summaries', async (t) => {
  const { dir } = await setup(t)
  const { runReport } = await import('../dist/index.js')
  const file = join(dir, 'access.log')
  const record = {
    ClientIP: '192.0.2.1',
    EdgeStartTimestamp: '2026-11-30T22:10:00Z',
    ClientRequestURI: '/pricing?email=private',
    ClientRequestUserAgent: 'GPTBot',
    EdgeResponseStatus: 200,
  }
  const header =
    '#Fields: date cs(User-Agent) cs-uri-stem sc-status c-ip cs-uri-query'
  const tsv =
    '2026-12-01\tGPTBot%2F1.0\t/pricing\t302\t192.0.2.2\ttoken=private'
  await writeFile(
    file,
    [
      '#Version: 1.0',
      header,
      tsv,
      'broken',
      JSON.stringify(record),
      JSON.stringify({ ...record, EdgeStartTimestamp: '1796080000000000000' }),
      JSON.stringify({ ...record, ClientIP: null }),
      '{'.repeat(70000),
      tsv,
    ].join('\r\n'),
  )
  const r = await runReport('site.access-logs', { file }, { allowFiles: true })
  assert.equal(r.data.lines, 7)
  assert.equal(r.data.parsed, 4)
  assert.equal(r.data.crawlers[0].hits, 4)
  assert.equal(r.data.verified, false)
  assert.doesNotMatch(JSON.stringify(r.data), /192\.0|email=|token=/)
  assert.match(r.coverage.reasons.join(' '), /3 of 7/)
  await writeFile(file, `${'x'.repeat(990)}\n${JSON.stringify(record)}`)
  const clipped = await runReport(
    'site.access-logs',
    { file, maxBytes: 1000 },
    { allowFiles: true },
  )
  assert.equal(clipped.data.parsed, 0)
  assert.equal(clipped.coverage.status, 'unavailable')
})
test('gate compares the actual URL set and weighted checks even when the page count stays constant', () => {
  const audit = (paths, affected) =>
    report(
      'site.seo-audit',
      {
        url,
        sample: {
          attempted: paths.length,
          returned: paths.length,
          usable: paths.length,
          failures: 0,
          truncated: 0,
        },
        checks: [
          { id: 'titles', max: 10, status: 'fail', affectedUrls: affected },
        ],
        pages: paths.map((url) => ({ url, status: 200 })),
        failures: [],
      },
      [],
      [{ ...finding, code: 'audit-titles' }],
    )
  const guide = url + '/guide',
    contact = url + '/contact'
  const before = audit([url, guide], [url])
  const after = audit([guide, url], [url, guide])
  const regression = checkRegression(before, after)
  assert.equal(regression.exitCode, 2)
  assert.equal(regression.sample.status, 'matched')
  assert.deepEqual(
    regression.newErrors.map((f) => f.url),
    [guide],
  )
  assert.equal(checkRegression(after, before).exitCode, 0)
  const drift = checkRegression(before, audit([url, contact], [url, contact]))
  assert.equal(drift.exitCode, 3)
  assert.equal(drift.sample.status, 'changed')
  after.data.checks[0].max = 20
  assert.equal(checkRegression(before, after).exitCode, 3)
  after.data.pages[0].truncated = ['Body']
  assert.equal(checkRegression(before, after).sample.status, 'unknown')
})
test('missing crawl and inspection pages cannot make a passing release gate', () => {
  const crawl = report('site.crawl', {
    start: url,
    pages: [{ url }],
    failures: [],
    limits: { maxPages: 10, maxDepth: 2 },
  })
  const next = structuredClone(crawl)
  next.data.failures.push({ url: url + '/other' })
  assert.equal(checkRegression(crawl, next).exitCode, 3)
  next.data.failures = []
  next.data.limits.maxDepth = 3
  assert.equal(checkRegression(crawl, next).exitCode, 3)
  const inspect = (verdict) =>
    report('index.inspect', {
      site: url,
      results: [{ url, verdict }],
      failures: [],
    })
  assert.equal(checkRegression(inspect('PASS'), inspect('')).exitCode, 3)
  assert.equal(
    checkRegression(inspect('PASS'), inspect('PASS')).sample.status,
    'matched',
  )
  const event = (eventName) =>
    report('analytics.conversions', { property: '123456', eventName })
  assert.throws(() => checkRegression(event('submit'), event('click')), {
    code: 'SCOPE_MISMATCH',
  })
})
