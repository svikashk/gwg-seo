import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runReport, summarizeCruxHistory } from '../dist/index.js'
import { Network } from '../dist/network.js'

const base = 'https://manuals.example'
const fixture = {
  env: { GOOGLE_API_KEY: 'testing' },
  now: new Date('2026-12-13T12:00:00Z'),
  fetch: async () => {
    throw Error('external provider blocked')
  },
}
const get = (id, args, ctx = {}) => runReport(id, args, { ...fixture, ...ctx })
function crux(cls, inp = [100, 100, 100, 100, 120]) {
  const periods = [1, 8, 15, 22, 29].map((day) => ({
    firstDate: { year: 2026, month: 10, day },
    lastDate: { year: 2026, month: 11, day },
  }))
  const metric = (p75s) => ({ percentilesTimeseries: { p75s } })
  return {
    collectionPeriods: periods,
    key: { origin: base },
    metrics: {
      cumulative_layout_shift: metric(cls),
      interaction_to_next_paint: metric(inp),
      largest_contentful_paint: metric([2000, 2000, 2000, 2100, 2100]),
    },
  }
}
test('CrUX applies thresholds before rounding and keeps stale components out of the current assessment', () => {
  const raw = crux(['0.1', 0.1, null, 0.1, '0.104'])
  const summary = summarizeCruxHistory(raw)
  assert.equal(summary.assessment.status, 'needs-improvement')
  const cls = summary.metrics.find((x) => x.name === 'CLS')
  assert.equal(cls.latest.p75, 0.104)
  assert.equal(cls.regressed, true)
  assert.equal(summary.metrics.find((x) => x.name === 'INP').regressed, false)
  assert.equal(summary.findings.length, 1)
  raw.metrics.interaction_to_next_paint.percentilesTimeseries.p75s[4] = null
  assert.deepEqual(summarizeCruxHistory(raw).assessment, {
    end: '2026-11-29',
    status: 'insufficient',
    missing: ['INP'],
  })
  raw.collectionPeriods[2] = raw.collectionPeriods[1]
  assert.deepEqual(summarizeCruxHistory(raw).findings, [])
})
test('history rejects malformed dates, wrong target or device, all-empty and misaligned series', async () => {
  const raw = crux([0.1, 0.1, 0.1, 0.1, 0.2])
  const run = (record) =>
    get(
      'site.cwv-history',
      { origin: base },
      { fetch: async () => Response.json({ record }) },
    )
  for (const record of [
    { ...raw, key: { origin: 'https://another.example' } },
    { ...raw, key: { origin: base, formFactor: 'PHONE' } },
    { ...raw, metrics: {} },
    {
      ...raw,
      metrics: {
        cumulative_layout_shift: { percentilesTimeseries: { p75s: [0.11] } },
      },
    },
    {
      ...raw,
      metrics: {
        cumulative_layout_shift: {
          percentilesTimeseries: { p75s: Array(5).fill(null) },
        },
      },
    },
  ]) {
    const r = await run(record)
    assert.equal(r.coverage.status, 'unavailable')
    assert.deepEqual(r.findings, [])
  }
  raw.collectionPeriods[4].lastDate.day = 31
  assert.equal((await run(raw)).coverage.status, 'unavailable')
  await assert.rejects(
    get('site.cwv-history', { url: 'https://user:example@manuals.example' }),
    { code: 'INVALID_URL' },
  )
})
test('PageSpeed preserves origin scope, discards invalid Lighthouse numbers and never charges an extra request for a duplicate', async () => {
  let calls = 0
  const r = await get(
    'site.pagespeed',
    {
      urls: [`${base}/guide`, `${base}/guide`],
      strategies: ['mobile', 'mobile'],
    },
    {
      fetch: async () => {
        calls++
        return Response.json({
          lighthouseResult: {
            runtimeError: { code: 'FAILED' },
            categories: { performance: { score: 1 } },
          },
          loadingExperience: {
            metrics: { CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: -1 } },
          },
          originLoadingExperience: {
            metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 4100 } },
          },
        })
      },
    },
  )
  assert.equal(calls, 1)
  assert.equal(r.data.results[0].fieldScope, 'origin')
  assert.equal(r.data.results[0].score, null)
  assert.equal(r.findings[0].url, base)
  const empty = await get(
    'site.pagespeed',
    { urls: [base] },
    {
      fetch: async () =>
        Response.json({
          lighthouseResult: { categories: { performance: { score: 50 } } },
        }),
    },
  )
  assert.equal(empty.coverage.status, 'unavailable')
})
function mockWeb(t, resources) {
  t.mock.method(Network.prototype, 'get', async (url) => {
    const name = new URL(url).pathname
    const body = resources[name] ?? 'missing'
    return {
      url,
      status: resources[name] === undefined ? 404 : 200,
      redirects: [],
      headers: {
        'content-type': name.endsWith('.txt')
          ? 'text/plain'
          : name.endsWith('.xml')
            ? 'application/xml'
            : 'text/html',
      },
      body,
    }
  })
}
test('date evidence distinguishes archives, comments, events, explicitly dated content and impossible dates', async (t) => {
  mockWeb(t, {
    '/robots.txt': 'User-agent: *\nAllow: /',
    '/archive':
      '<title>2021 annual report</title><time datetime="2026-12-15">event</time><p>Currently available</p>',
    '/edition': `<title>Best chargers 2023</title><time itemprop="datePublished" datetime="2023-02-01">Published</time><script type="application/ld+json">${JSON.stringify({ '@type': 'Article', dateModified: '2023-02-31', comment: { datePublished: '2026-12-12' } })}</script>`,
    '/new': '<time class="updated" datetime="2026-12-12">Updated</time>',
  })
  const r = await get('site.freshness', {
    urls: ['/archive', '/edition', '/new'].map((p) => base + p),
  })
  const [archive, edition, current] = r.data.pages
  assert.equal(archive.ageDays, null)
  assert.equal(archive.unclassifiedTimes, 1)
  assert.deepEqual(
    r.findings.filter((f) => f.url === archive.url).map((f) => f.code),
    ['date-signals-missing'],
  )
  assert.equal(edition.published, '2023-02-01')
  assert.equal(edition.modified, '')
  assert.equal(current.ageDays, 1)
  assert.ok(
    r.findings.some(
      (f) => f.code === 'title-year-outdated' && f.url === edition.url,
    ),
  )
})
test('a missing page in either audit keeps HTTP evidence without optimization advice for its error template', async (t) => {
  mockWeb(t, { '/robots.txt': 'User-agent: *\nAllow: /' })
  const url = `${base}/old`
  const a = await get('page.audit', { url })
  const b = await get('site.url-batch', { urls: [url, `${url}#top`] })
  for (const r of [a, b])
    assert.deepEqual(
      r.findings.map((f) => f.code),
      ['http-error'],
    )
  assert.equal(b.data.pages[0].indexable, false)
  assert.equal(b.data.pages[0].noindex, false)
  assert.equal(b.data.duplicateInputs, 1)
})
async function log(t, lines) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-log-evidence-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'test.log')
  await writeFile(file, `${lines.join('\n')}\n`)
  return file
}
const line = (
  target,
  status = 200,
  method = 'GET',
  day = '01',
  bot = 'GPTBot',
) =>
  `192.0.2.1 - - [${day}/Dec/2026:12:00:00 +0000] "${method} ${target} HTTP/1.1" ${status} 124 "-" "${bot}/1.0"`
test('end sampling keeps whole lines and drops broken timestamps and bogus statuses', async (t) => {
  const file = await log(t, [
    ...Array(28).fill(line('/earlier')),
    line('/recent', 200, 'GET', '12'),
    line('/bogus', 200, 'GET', '32'),
    line('/bad', 999),
  ])
  const run = (readFrom) =>
    get(
      'site.access-logs',
      { file, maxBytes: 1000, readFrom },
      { allowFiles: true },
    )
  const start = await run('start'),
    end = await run('end')
  assert.equal(start.data.crawlers[0].lastDay, '2026-12-01')
  assert.equal(end.data.crawlers[0].lastDay, '2026-12-12')
  assert.equal(end.data.clipped, true)
  assert.equal(end.data.lines - end.data.parsed, 2)
  assert.equal(end.data.crawlers[0].errorShare, 0)
})
test('AI coverage only counts matching GET 200s and keeps request statuses and verification limits', async (t) => {
  mockWeb(t, {
    '/robots.txt': `User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml`,
    '/sitemap.xml': `<urlset>${['/a', '/b', '/c', '/d', '/e'].map((p) => `<url><loc>${base}${p}</loc></url>`).join('')}</urlset>`,
  })
  const file = await log(t, [
    line('/a'),
    line('/b', 403),
    line('/c', 200, 'HEAD'),
    line('/d?query=private'),
    line('/e/'),
    line('/b', 301),
    JSON.stringify({
      ClientIP: '192.0.2.2',
      EdgeStartTimestamp: '2026-12-13T02:00:00Z',
      ClientRequestURI: '/b',
      ClientRequestHost: 'another.example',
      ClientRequestMethod: 'GET',
      ClientRequestUserAgent: 'GPTBot',
      EdgeResponseStatus: 200,
    }),
  ])
  const r = await get(
    'site.ai-bot-fetches',
    { url: base, file },
    { allowFiles: true },
  )
  const fam = r.data.families.find((f) => f.family === 'OpenAI GPTBot')
  assert.equal(fam.sitemapPagesRequested, 3)
  assert.equal(fam.sitemapPagesFetched, 1)
  assert.equal(fam.requests, 6)
  assert.equal(fam.coverage, 0.2)
  assert.equal(r.data.log.outsideHost, 1)
  assert.equal(r.data.evidence, 'user-agent-claim')
  assert.equal(r.data.neverFetched.count, 4)
  assert.ok(!JSON.stringify(r).includes('private'))
  const empty = await get(
    'site.ai-bot-fetches',
    { url: base, file: await log(t, ['garbage']) },
    { allowFiles: true },
  )
  assert.deepEqual(empty.findings, [])
  assert.equal(empty.data.neverFetched.count, null)
})

test('rendering compares markup with markup and keeps response headers separate', async (t) => {
  const { setRenderer } = await import('../dist/browser.js')
  t.after(() => setRenderer(undefined))
  const html =
    '<html><head><title>Tools</title></head><body>Current inventory</body></html>'
  t.mock.method(Network.prototype, 'get', async (url) => ({
    url,
    status: 200,
    headers: {
      'content-type': url.endsWith('.txt') ? 'text/plain' : 'text/html',
      'x-robots-tag': 'noindex',
    },
    body: url.endsWith('.txt') ? 'User-agent: *\nAllow: /' : html,
    redirects: [],
  }))
  setRenderer(async () => ({
    async render(url) {
      return {
        url,
        finalUrl: url,
        status: url.endsWith('error') ? 503 : 200,
        html: url.endsWith('meta')
          ? html.replace(
              '</head>',
              '<meta name="robots" content="noindex"></head>',
            )
          : html,
        xRobotsTag: 'noindex',
        blockedRequests: 0,
        requests: 1,
        timeMs: 1,
      }
    },
    async close() {},
  }))
  const r = await get(
    'site.render-compare',
    { url: base, urls: ['/same', '/meta', '/error'].map((u) => base + u) },
    { network: { allowPrivate: true } },
  )
  assert.equal(r.data.pages.length, 2)
  assert.deepEqual(r.data.pages[0].xRobotsTag, {
    raw: 'noindex',
    browser: 'noindex',
  })
  assert.deepEqual(r.data.pages[0].changedFields, [])
  assert.equal(
    r.findings.filter((f) => f.code === 'js-robots-change').length,
    1,
  )
  assert.equal(r.findings[0].url, `${base}/meta`)
  assert.equal(r.data.failures[0].code, 'RENDER_STATUS')
})
test('a terminal response at the hop limit is checked, and a HEAD miss requires GET confirmation', async (t) => {
  mockWeb(t, { '/robots.txt': 'User-agent: *\nAllow: /' })
  const requests = []
  t.mock.method(Network.prototype, 'hop', async (url, method) => {
    requests.push([url, method])
    const next = { '/first': '/second', '/second': '/last' }[
      new URL(url).pathname
    ]
    return {
      url,
      status: next ? 301 : method === 'HEAD' ? 404 : 200,
      headers: next ? { location: base + next } : {},
    }
  })
  const run = (path) =>
    get('site.redirects', { urls: [base + path], variants: false, maxHops: 1 })
  const r = await run('/second')
  assert.equal(r.data.traces[0].outcome, 'redirected')
  assert.equal(r.data.traces[0].final.status, 200)
  assert.deepEqual(requests.at(-1), [`${base}/last`, 'GET'])
  const short = await run('/first')
  assert.equal(short.data.traces[0].outcome, 'too-long')
  assert.equal(short.coverage.status, 'partial')
  assert.equal(short.data.traces[0].final.url, `${base}/second`)
})
test('search.opportunities dispatch applies inclusive cutoffs and respects the upstream cap', async () => {
  const rows = [4, 20, 3.99, 20.01, 6].map((position, i) => ({
    position,
    clicks: 0,
    ctr: 0,
    impressions: i === 4 ? 99 : 100,
    keys: [`test${i}`],
  }))
  const r = await get(
    'search.opportunities',
    {
      site: `${base}/`,
      dimensions: ['query'],
      maxRows: 5,
      startDate: '2026-11-01',
      endDate: '2026-11-28',
    },
    {
      google: {
        accessToken: 'fixture',
        fetch: async () => Response.json({ rows }),
      },
    },
  )
  assert.deepEqual(
    r.data.rows.map((x) => x.position),
    [4, 20],
  )
  assert.equal(r.coverage.status, 'partial')
})
test('crawl history preserves missing-page compatibility while separating failed and recovered URLs', async () => {
  const { diffCrawls } = await import('../dist/reports/technical-crawl.js')
  const before = {
    pages: [{ url: '/retry' }, { url: '/absent' }],
    failures: [{ url: '/back', code: 'TIMEOUT' }],
    findings: [],
  }
  const after = {
    pages: [{ url: '/back' }],
    failures: [{ url: '/retry', code: 'ROBOTS_DISALLOWED' }],
    findings: [],
  }
  const r = diffCrawls(before, after)
  assert.deepEqual(r.removedPages, ['/retry', '/absent'])
  assert.deepEqual(
    r.absent.map((x) => x.reason),
    ['fetch-failed', 'not-in-sample'],
  )
  assert.deepEqual(r.recovered, [{ url: '/back', previousFailure: 'TIMEOUT' }])
})
test('internal linking discovery keeps optional demand separate from public prerequisites', async () => {
  const { describeReport } = await import('../dist/index.js')
  const report = describeReport('site.link-suggestions')
  assert.deepEqual(report.requires, ['web'])
  assert.ok(report.inputSchema.properties.site)
})
test('capped query mixes remain inspectable but cannot create findings or displace measured page losses', async () => {
  const rows = [10, 9, 1, 0, 0, 0, 0].map((clicks, i) => ({
    keys: [`query ${i}`, `${base}/${i}`],
    clicks,
    impressions: 100,
    position: 6,
    ctr: clicks / 100,
  }))
  const run = (id, maxRows = 3, extra = {}) =>
    get(
      id,
      {
        site: `${base}/`,
        startDate: '2026-11-01',
        endDate: '2026-11-28',
        maxRows,
        ...extra,
      },
      {
        google: {
          accessToken: 'test',
          fetch: async (_, init) => {
            const { dimensions, rowLimit, startDate } = JSON.parse(init.body)
            if (dimensions.length === 1) {
              const clicks = startDate === '2026-11-01' ? 5 : 35
              return Response.json({
                rows: [
                  {
                    keys: [`${base}/loss`],
                    clicks,
                    impressions: 100,
                    ctr: clicks / 100,
                    position: 7,
                  },
                ],
              })
            }
            return Response.json({ rows: rows.slice(0, rowLimit) })
          },
        },
      },
    )
  for (const id of ['search.quick-wins', 'search.ctr-gaps']) {
    const r = await run(id)
    assert.ok(r.data.rows.length)
    assert.equal(r.data.sampleOnly, true)
    assert.deepEqual(r.findings, [])
    assert.ok((await run(id, 4)).data.sampleOnly)
    assert.equal((await run(id, 8)).data.sampleOnly, false)
  }
  const ranked = await run('reporting.action-list')
  assert.deepEqual(
    ranked.data.actions.map((a) => a.type),
    ['decay'],
  )
  const conversions = {
    goal: 'Booking',
    startDate: '2026-11-01',
    endDate: '2026-11-28',
    pages: [
      { url: rows[2].keys[1], organicSessions: 100, convertedSessions: 100 },
    ],
  }
  for (const id of ['reporting.action-list', 'reporting.month-plan']) {
    const weighted = await run(id, 3, { conversions })
    const actions =
      weighted.data.actions ?? weighted.data.weeks.flatMap((w) => w.actions)
    assert.deepEqual(
      actions.map((a) => a.type),
      ['decay'],
    )
    assert.equal(weighted.data.conversionRanking.eligibleActions, 0)
  }
  const refresh = await run('search.refresh-queue')
  assert.equal(refresh.data.rows.length, 1)
  assert.equal(refresh.data.rows[0].components.strikingImpressions, null)
  assert.equal(refresh.data.rows[0].components.lostClicks, 30)
  assert.ok(refresh.data.rows.every((r) => r.components.ctrClickGap === null))
  for (const row of rows) row.keys[0] = 'same query'
  rows[3].impressions = 1000
  const split = await run('search.cannibalization')
  assert.equal(split.data.sampleOnly, true)
  assert.equal(split.data.total, 1)
  assert.deepEqual(split.findings, [])
  for (const row of rows) {
    row.keys[0] =
      'compare hubspot, salesforce, pipedrive and close crm pricing for startups'
    row.clicks = 0
    row.ctr = 0
  }
  const bots = await run('search.agent-queries')
  assert.equal(bots.data.sampleOnly, true)
  assert.equal(bots.data.agentImpressionShare, 1)
  assert.deepEqual(bots.findings, [])
  assert.ok(
    (await run('search.agent-queries', 8)).findings.some(
      (f) => f.code === 'agent-traffic-dominant',
    ),
  )
})
