import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'csv-parse/sync'
import {
  analyzeCrawlerResponses,
  briefReport,
  Network,
  renderReport,
  runReport,
} from '../dist/index.js'
import { acrossSurfaces, offline } from './offline-surfaces.mjs'

const origin = 'https://shop.example'
const agent = 'GPTBot'
const robotsText =
  'User-agent: *\nDisallow: /members\nAllow: /members/open\nDisallow: /catalog?item=hidden'
const row = (status = 403, i = 0, path = '/pricing?test=confidential') => ({
  agent,
  url: origin + path,
  status,
  observedAt: `2026-01-01T01:20:${String(i).padStart(2, '0')}Z`,
})
const sample = (rows, source = 'fixture') => ({ source, rows })
const paths = [
  '/pricing?test=confidential',
  '/members',
  '/members/open',
  '/catalog?item=hidden',
  '/catalog?item=public',
]
const example = {
  url: origin,
  robotsText,
  paths,
  responseSample: sample([
    row(),
    row(200, 1),
    row(401, 2, '/members'),
    row(302, 3),
    row(429, 4),
    row(304, 5),
    row(451, 6, '/members/open'),
    row(403, 7, '/catalog?item=hidden'),
    row(503, 8, '/catalog?item=public'),
    row(403, 9),
  ]),
}
const id = 'site.bot-access'
test('HTTP evidence preserves exact response scope across CLI, Node, local MCP, private CSV and brief output', async (t) => {
  const ctx = await offline(t)
  t.mock.method(Network.prototype, 'get', assert.fail)
  const r = await (await acrossSurfaces(t, ctx))(id, example)
  const { http, robotsStatus, policySource } = r.data
  assert.deepEqual(
    [http.source, robotsStatus, policySource],
    ['fixture', null, 'supplied'],
  )
  assert.deepEqual(http.summary, {
    observations: 10,
    pairs: 5,
    success: 1,
    denied: 5,
    allowedButDenied: 3,
    allowedButDeniedPairs: 2,
    mixedPairs: 1,
    unknownPolicy: 0,
    redirect: 1,
    rateLimited: 1,
    other: 2,
  })
  assert.deepEqual(
    http.rows.map((x) => x.allowed),
    [true, true, false, true, true, true, true, false, true, true],
  )
  assert.equal(http.rows[5].outcome, 'other')
  assert.equal(
    r.findings.filter((f) => f.code === 'crawler-response-denied').length,
    1,
  )
  const csv = renderReport(r, 'csv')
  const brief = briefReport(r)
  assert.doesNotMatch(
    JSON.stringify(brief) + csv,
    /confidential|item=hidden|shop\.example/,
  )
  assert.ok(
    brief.evidence.some(
      (e) => e.ref === '/data/http/rows/0/status' && e.value === 403,
    ),
  )
  assert.ok(
    brief.evidence.some(
      (e) => e.ref === '/data/http/summary' && e.value.allowedButDenied === 3,
    ),
  )
  assert.deepEqual(
    parse(csv, { columns: true }).map((x) => +x.pair),
    [1, 1, 2, 1, 1, 1, 3, 4, 5, 1],
  )
  for (const format of ['markdown', 'html'])
    assert.equal(
      renderReport(r, format).match(/3 denials on allowed paths/g)?.length,
      1,
    )
  assert.equal(Network.prototype.get.mock.callCount(), 0)
})
test('response comparison rejects mismatched scope, unsupported identity, unsafe targets and duplicate events before policy acquisition', async (t) => {
  const ctx = await offline(t)
  const request = t.mock.method(Network.prototype, 'get', assert.fail)
  const a = row()
  const bad = [
    { ...a, agent: 'Applebot-Extended' },
    { ...a, agent: 'Google-Extended' },
    { ...a, agent: 'BadGPTBot' },
    { ...a, verified: true },
    { ...a, ip: '192.0.2.1' },
    { ...a, status: 600 },
    { ...a, status: 100 },
    { ...a, status: '200' },
    { ...a, observedAt: '2026-01-32T00:00:00Z' },
    { ...a, observedAt: '2026-01-10T24:00:00Z' },
    { ...a, observedAt: '2026-03-01T00:00:00Z' },
    ...[
      '/pricing',
      '/pricing/?test=confidential',
      '/pricing?test=other',
      '/pricing?test=confidential#x',
      '/a/../pricing?test=confidential',
      '/%2e%2e/pricing?test=confidential',
    ].map((path) => row(200, 0, path)),
    { ...a, url: a.url.replace('https:', 'http:') },
    { ...a, url: a.url.replace('shop', 'other') },
    { ...a, url: a.url.replace('shop', 'user@shop') },
  ]
  for (const r of bad)
    await assert.rejects(
      runReport(
        id,
        { ...example, robotsText: undefined, responseSample: sample([r]) },
        ctx,
      ),
      { code: 'INVALID_INPUT' },
    )
  for (const replacement of [
    a,
    {
      ...a,
      status: 200,
      observedAt: a.observedAt.replace('Z', '.000Z'),
      agent: 'gptbot',
    },
  ])
    await assert.rejects(
      runReport(
        id,
        {
          ...example,
          robotsText: undefined,
          responseSample: sample([a, replacement]),
        },
        ctx,
      ),
      /Duplicate/,
    )
  assert.equal(request.mock.callCount(), 0)
  const policy = [{ agent, url: a.url, allowed: true }]
  assert.throws(
    () => analyzeCrawlerResponses([...policy, ...policy], sample([a])),
    /uplicate/,
  )
  assert.throws(
    () => analyzeCrawlerResponses(policy, sample([a], 'verified')),
    /source/,
  )
  const rows = Array.from({ length: 500 }, (_, i) => ({
    ...a,
    observedAt: new Date(Date.parse(a.observedAt) + i).toISOString(),
  }))
  assert.equal(
    analyzeCrawlerResponses(policy, sample(rows), ctx.now).summary
      .allowedButDeniedPairs,
    1,
  )
  assert.throws(
    () => analyzeCrawlerResponses(policy, sample([...rows, a])),
    /500/,
  )
})
test('unavailable and missing policies preserve observations with unknown permissions without sending private URLs', async (t) => {
  const ctx = await offline(t)
  for (const status of [200, 403, 404, 429, 500, null]) {
    const request = t.mock.method(Network.prototype, 'get', async (url) => {
      if (!status) throw Error('unavailable')
      return {
        status,
        url,
        headers: {},
        body: '<html>failed</html>',
        redirects: [],
      }
    })
    const result = await runReport(
      id,
      { ...example, robotsText: undefined },
      ctx,
    )
    assert.equal(request.mock.callCount(), 1)
    assert.equal(request.mock.calls[0].arguments[0], `${origin}/robots.txt`)
    assert.equal(result.coverage.status, 'partial')
    assert.equal(result.data.http.summary.denied, 5)
    assert.equal(result.data.http.summary.unknownPolicy, 10)
    assert.equal(result.data.http.summary.allowedButDenied, null)
    assert.equal(result.data.http.summary.allowedButDeniedPairs, null)
    assert.ok(
      result.data.http.rows.every(
        (r) => r.allowed === null && r.allowedButDenied === null,
      ),
    )
    assert.ok(
      result.data.crawlers.every((c) =>
        c.paths.every((p) => p.allowed === null),
      ),
    )
    assert.deepEqual(result.findings, [])
    assert.match(
      renderReport(result, 'markdown'),
      /Policy comparison unavailable/,
    )
    request.mock.restore()
  }
})
function setupLog(t, policy = true) {
  return t.mock.method(Network.prototype, 'get', async (url) => {
    const robots = url === `${origin}/robots.txt`
    return {
      url,
      status: robots && !policy ? 404 : 200,
      headers: {},
      redirects: [],
      body: robots
        ? `${robotsText}\nSitemap: ${origin}/sitemap.xml`
        : '<urlset><url><loc>' +
          origin +
          '/pricing</loc></url><url><loc>' +
          origin +
          '/members</loc></url></urlset>',
    }
  })
}
const log = (
  ua,
  status = 200,
  target = '/pricing',
  ip = '192.0.2.1',
  method = 'GET',
) =>
  ip +
  ' - - [01/Jan/2026:00:00:00 +0000] "' +
  method +
  ' ' +
  target +
  ' HTTP/1.1" ' +
  status +
  ' 100 "-" "' +
  ua +
  '"'
test('embedded labels, two claimed products and usage controls cannot manufacture AI sitemap fetches', async (t) => {
  const ctx = await offline(t)
  setupLog(t)
  const file = join(ctx.store.root, 'synthetic.log')
  await writeFile(
    file,
    [
      'NotGPTBot',
      'GPTBot-Extra',
      'Applebot-Extended',
      'GPTBot/1.0 ClaudeBot/2',
      'Mozilla/5.0 (+https://shop.example/GPTBot)',
    ]
      .map((ua) => log(ua))
      .join('\n'),
  )
  const r = await runReport(
    'site.ai-bot-fetches',
    { url: origin, file },
    { ...ctx, allowFiles: true },
  )
  assert.deepEqual(
    [r.data.log.unknownToken, r.data.log.counted, r.data.neverFetched.count],
    [5, 0, null],
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.deepEqual(r.data.pages, [])
})
test('verified log denials and mixed fetches join only exact sitemap GETs, retaining claims and missing policy separately', async (t) => {
  const ctx = await offline(t)
  const web = setupLog(t)
  const file = join(ctx.store.root, 'log')
  const ua = 'Mozilla/5.0 (compatible; GPTBot/1.1; +https://example.com/gptbot)'
  await writeFile(
    file,
    [
      log(ua),
      log(ua, 403),
      log(ua, 429),
      log(ua, 403, '/members'),
      log(ua, 403, '/pricing?secret=1'),
      log(ua, 403, '/pricing/'),
      log(ua, 403, '/pricing', '192.0.2.1', 'HEAD'),
      log(ua, 403, '/pricing', '198.51.100.5'),
      log('GPTBot-Extra', 403),
    ].join('\n'),
  )
  const run = (verify) =>
    runReport(
      'site.ai-bot-fetches',
      { url: origin, file, verify },
      {
        ...ctx,
        allowFiles: true,
        fetch: async (url) => {
          assert.equal(String(url), 'https://openai.com/gptbot.json')
          return Response.json({ prefixes: [{ ipv4Prefix: '192.0.2.0/24' }] })
        },
      },
    )
  const unverified = await run(false)
  assert.equal(unverified.data.httpEvidence.allowedButDenied, 2)
  assert.equal(unverified.data.evidence, 'user-agent-claim')
  const r = await run(true)
  const { httpEvidence: h } = r.data
  assert.deepEqual(
    [
      h.pairs,
      h.requests,
      h.unknownPolicy,
      h.denied,
      h.allowedButDenied,
      h.allowedButDeniedPairs,
      h.rateLimited,
      h.alsoFetched,
    ],
    [2, 4, 0, 2, 1, 1, 1, 1],
  )
  assert.equal(h.sample[0].url, `${origin}/pricing`)
  assert.equal(h.sample[0].lastDeniedDay, '2026-01-01')
  assert.equal(r.data.log.excluded, 1)
  assert.equal(r.data.evidence, 'verified-request')
  assert.equal(r.data.pages.length, 1)
  assert.ok(r.findings.some((f) => f.code === 'crawler-response-denied'))
  assert.doesNotMatch(JSON.stringify(r), /192\.0\.2|198\.51|secret=1/)
  assert.ok(
    briefReport(r).evidence.some(
      (e) => e.ref === '/data/httpEvidence/allowedButDenied' && e.value === 1,
    ),
  )
  web.mock.restore()
  setupLog(t, false)
  const missing = await run(true)
  assert.equal(missing.data.httpEvidence.allowedButDenied, null)
  assert.equal(missing.data.httpEvidence.unknownPolicy, 4)
  assert.ok(!missing.findings.some((f) => f.code === 'crawler-response-denied'))
})

test('common and edge logs grant no vendor credit to ambiguous products even inside a vendor range', async (t) => {
  const ctx = await offline(t)
  const file = join(ctx.store.root, 'claims.log')
  const agents = [
    'notGPTBot',
    'Applebot-Extended',
    'GPTBot Googlebot',
    'https://example.com/GPTBot',
    'ClaudeBot Claude-SearchBot',
    'GPTBot/1.0 Google-Extended',
    'GPTBot ' + 'x'.repeat(4100),
    'Mozilla/5.0 (compatible; GPTBot/1.0; +https://example.com/GPTBot)',
  ]
  for (const edge of [false, true]) {
    await writeFile(
      file,
      agents
        .map((ua) =>
          edge
            ? JSON.stringify({
                ClientIP: '192.0.2.1',
                EdgeStartTimestamp: '2026-01-01T00:00:00Z',
                ClientRequestURI: '/pricing',
                EdgeResponseStatus: 200,
                ClientRequestMethod: 'GET',
                ClientRequestUserAgent: ua,
              })
            : log(ua),
        )
        .join('\n'),
    )
    const result = await runReport(
      'site.access-logs',
      { file, verify: true },
      {
        ...ctx,
        allowFiles: true,
        fetch: async (url) => {
          assert.equal(String(url), 'https://openai.com/gptbot.json')
          return Response.json({ prefixes: [{ ipv4Prefix: '192.0.2.0/24' }] })
        },
      },
    )
    assert.equal(result.data.parsed, agents.length)
    const vendors = result.data.crawlers.filter(
      (f) => f.family !== 'Other bots',
    )
    assert.deepEqual(
      vendors.map((f) => [f.family, f.hits, f.verification.hits.verified]),
      [['OpenAI GPTBot', 1, 1]],
    )
  }
})
