import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import {
  LocalStore,
  parseRedirectMap,
  planRedirects,
  runReport,
  topicOverlap,
} from '../dist/index.js'

let server, base, dir, store
const CRAWL = 'crawl-0123456789ab-1765000000000-abc123'

const html = (title, head = '') =>
  `<!doctype html><html><head><title>${title}</title>${head}</head><body><h1>${title}</h1><p>Body text.</p></body></html>`

function routes() {
  const canon = (p) => `<link rel="canonical" href="${base}${p}">`
  const go = (status, to) => ({ status, location: to })
  return {
    '/old-a': go(301, '/new-a'),
    '/new-a': { body: html('Pricing plans for teams', canon('/new-a')) },
    '/old-b': go(301, '/mid'),
    '/mid': go(302, '/new-b'),
    '/new-b': { body: html('Docs home', canon('/new-b')) },
    '/old-c': go(301, '/wrong'),
    '/wrong': { body: html('Wrong page', canon('/wrong')) },
    '/old-d': go(301, '/gone'),
    '/old-e': go(301, '/hidden'),
    '/hidden': {
      body: html('Hidden', '<meta name="robots" content="noindex">'),
    },
    '/old-f': go(308, '/canon'),
    '/canon': { body: html('Canon page', canon('/new-a')) },
    '/old-g': { body: html('Still here') },
    '/old-h': go(301, '/topic'),
    '/topic': { body: html('Careers at Acme', canon('/topic')) },
  }
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gwg-mig-'))
  store = new LocalStore(join(dir, 'store'))
  server = createServer((req, res) => {
    const path = new URL(req.url, base).pathname
    if (path === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('User-agent: *\nAllow: /\n')
    }
    const r = routes()[path]
    if (!r) {
      res.writeHead(404, { 'content-type': 'text/html' })
      return res.end(html('Not found'))
    }
    if (r.location) {
      res.writeHead(r.status, { location: r.location })
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(r.body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  const page = (p, title) => ({
    url: `${base}${p}`,
    status: 200,
    title,
    description: '',
    canonical: '',
    indexable: true,
    h1: 1,
    words: 100,
    redirectedFrom: '',
  })
  await store.write(CRAWL, {
    kind: 'gwg-crawl',
    version: 1,
    start: `${base}/`,
    generatedAt: '2026-11-01T00:00:00Z',
    coverage: { status: 'complete', reasons: [] },
    pages: [
      page('/old-a', 'Pricing plans for small teams'),
      page('/old-h', 'Pricing calculator for agencies'),
      page('/old-z', 'Forgotten page'),
    ],
    failures: [],
    findings: [],
  })
})
after(async () => {
  server.close()
  await rm(dir, { recursive: true, force: true })
})

const ctx = () => ({ network: { allowPrivate: true }, store })

test('site.migration-check flags every redirect map defect', async () => {
  const csv = [
    'old_url,new_url',
    ...['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(
      (k) =>
        `${base}/old-${k},${
          {
            a: '/new-a',
            b: '/new-b',
            c: '/new-c',
            d: '/gone',
            e: '/hidden',
            f: '/canon',
            g: '/new-g',
            h: '/topic',
          }[k]
        }`,
    ),
  ].join('\n')
  const r = await runReport(
    'site.migration-check',
    { csv, crawlId: CRAWL, concurrency: 3 },
    ctx(),
  )
  const by = Object.fromEntries(
    r.data.results.map((x) => [x.oldUrl.slice(base.length), x]),
  )
  assert.equal(r.data.rows, 8)
  assert.deepEqual(by['/old-a'].issues, [])
  assert.equal(by['/old-a'].outcome, 'ok')
  assert.equal(by['/old-a'].topicOverlap, 0.75)
  assert.deepEqual(by['/old-b'].issues.sort(), [
    'migration-chain',
    'migration-temporary-redirect',
  ])
  assert.deepEqual(by['/old-c'].issues, ['migration-wrong-target'])
  assert.deepEqual(by['/old-d'].issues, ['migration-target-error'])
  assert.equal(by['/old-d'].finalStatus, 404)
  assert.deepEqual(by['/old-e'].issues, ['migration-target-noindex'])
  assert.deepEqual(by['/old-f'].issues, ['migration-canonical-elsewhere'])
  assert.deepEqual(by['/old-g'].issues, ['migration-not-redirected'])
  assert.deepEqual(by['/old-h'].issues, ['migration-lost-topic'])
  assert.deepEqual(r.data.unmapped, [`${base}/old-z`])
  assert.equal(r.data.summary.ok, 1)
  assert.equal(r.data.summary.withIssues, 7)
  assert.ok(r.findings.some((f) => f.code === 'migration-unmapped-url'))
  assert.equal(r.findings[0].severity, 'error')
})

test('site.migration-check without a crawl skips topic checks and reads files only when allowed', async () => {
  const r = await runReport(
    'site.migration-check',
    { csv: `${base}/old-a,${base}/new-a\nnot a url,x\n` },
    ctx(),
  )
  assert.equal(r.data.rows, 1)
  assert.equal(r.data.rejected.length, 1)
  assert.equal(r.data.results[0].topicOverlap, null)
  assert.ok(r.coverage.reasons.some((x) => /No pre-migration crawl/.test(x)))
  const file = join(dir, 'map.csv')
  await writeFile(file, `${base}/old-a,/new-a\n`)
  await assert.rejects(runReport('site.migration-check', { file }, ctx()), {
    code: 'FILES_NOT_ALLOWED',
  })
  const ok = await runReport(
    'site.migration-check',
    { file },
    { ...ctx(), allowFiles: true },
  )
  assert.equal(ok.data.summary.ok, 1)
  await assert.rejects(
    runReport('site.migration-check', { csv: 'a', file }, ctx()),
    { code: 'INVALID_INPUT' },
  )
  const bad = await runReport(
    'site.migration-check',
    { csv: 'old_url,new_url\nnope,nope\n' },
    ctx(),
  )
  assert.equal(bad.coverage.status, 'unavailable')
})

test('site.migration-plan proposes pairs by path and title with confidence', async () => {
  const r = await runReport(
    'site.migration-plan',
    {
      oldUrls: [
        {
          url: 'https://old.ex.com/blog/seo-audit-guide',
          title: 'SEO audit guide',
        },
        { url: 'https://old.ex.com/pricing', title: 'Pricing' },
        { url: 'https://old.ex.com/team/jobs', title: 'Join the crew' },
        { url: 'https://old.ex.com/zzz-legacy', title: 'Legacy widget' },
      ],
      newUrls: [
        { url: 'https://ex.com/pricing', title: 'Pricing plans' },
        {
          url: 'https://ex.com/resources/seo-audit-guide',
          title: 'The SEO audit guide',
        },
        { url: 'https://ex.com/careers', title: 'Careers' },
      ],
    },
    {},
  )
  const pair = (old) => r.data.pairs.find((p) => p.oldUrl.endsWith(old))
  assert.equal(pair('/pricing').newUrl, 'https://ex.com/pricing')
  assert.equal(pair('/pricing').score, 1)
  assert.equal(pair('/pricing').confidence, 'high')
  assert.equal(
    pair('/seo-audit-guide').newUrl,
    'https://ex.com/resources/seo-audit-guide',
  )
  assert.equal(pair('/seo-audit-guide').confidence, 'high')
  assert.deepEqual(
    r.data.unmatchedOld.map((u) => u.url),
    ['https://old.ex.com/team/jobs', 'https://old.ex.com/zzz-legacy'],
  )
  assert.deepEqual(r.data.unmatchedNew, ['https://ex.com/careers'])
  assert.match(r.data.csv, /^old_url,new_url\n/)
  assert.equal(r.findings.length, 2)
  await assert.rejects(
    runReport('site.migration-plan', { oldUrls: ['https://a.ex.com/'] }, {}),
    { code: 'INVALID_INPUT' },
  )
})

test('migration helpers parse maps and measure topic overlap', () => {
  const m = parseRedirectMap(
    'from,to\n"https://ex.com/a?x=1,2",/b\n"https://ex.com/a?x=1,2",/c\n',
  )
  assert.deepEqual(m.rows, [
    { line: 2, oldUrl: 'https://ex.com/a?x=1,2', newUrl: 'https://ex.com/b' },
  ])
  assert.equal(m.rejected.length, 1)
  assert.equal(topicOverlap('Pricing plans', 'Pricing for teams'), 0.5)
  assert.equal(topicOverlap('', 'x'), null)
  const p = planRedirects([{ url: 'https://a.ex.com/x' }], [], {})
  assert.equal(p.unmatchedOld.length, 1)
})

test('migration keeps case and product identity, withholding ambiguous destinations', async () => {
  const old = 'https://old.example/products/?id=phone'
  const target = 'https://new.example/products/?id=phone'
  const other = 'https://new.example/products/?id=bra'
  const plan = async (newUrls) =>
    await runReport(
      'site.migration-plan',
      { oldUrls: [{ url: old, title: 'Phones' }], newUrls },
      {},
    )
  const phone = { url: target, title: 'Phones' }
  const different = { url: other, title: 'Underwear' }
  for (const candidates of [
    [phone, different],
    [different, phone],
    [phone, { url: 'https://new.example/Products/?id=phone' }],
  ]) {
    const r = await plan(candidates)
    assert.equal(r.data.pairs[0].newUrl, target)
    assert.equal(r.data.pairs[0].confidence, 'high')
  }
  const mismatch = await plan([different])
  assert.equal(mismatch.data.pairs.length, 0)
  const ambiguous = await plan([
    phone,
    { url: 'https://other.example/products/?id=phone' },
  ])
  assert.equal(ambiguous.data.pairs.length, 0)
  assert.match(ambiguous.findings[0].observation, /tied/)
  assert.equal(ambiguous.data.csv, 'old_url,new_url')
})
