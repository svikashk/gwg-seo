import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import tls from 'node:tls'
import {
  analyzeText,
  buildSitemapXml,
  imageDimensions,
  pageModifiedDate,
  runReport,
  summarizeCertificate,
} from '../dist/index.js'

const ctx = { network: { allowPrivate: true } }
const requests = []
let base
const server = http.createServer((req, res) => {
  requests.push(req.url)
  if (req.url === '/robots.txt')
    return res.end('User-agent: *\nDisallow: /private')
  if (req.url === '/old') {
    res.writeHead(301, { location: '/' })
    return res.end()
  }
  if (req.url === '/image') {
    const bytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000004b000000276',
      'hex',
    )
    res.writeHead(200, { 'Content-Type': 'image/png' })
    return res.end(bytes)
  }
  res.writeHead(req.url === '/gone' ? 404 : 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'max-age=600',
    'Set-Cookie': 'session=fake-private-value',
    'Server-Timing': 'edge;dur=2',
  })
  res.end(`<html lang="en"><head><title>Guide to red shoes</title>
 <meta name="robots" content="${req.url === '/hide' ? 'noindex' : 'max-image-preview:none'}">
 <meta property="og:title" content="Red shoes"><meta property="og:image" content="${req.url === '/restricted' ? '/private' : '/image'}">
 <meta name="twitter:card" content="summary_large_image">
 <meta property="article:modified_time" content="2026-10-04"></head>
 <body><h1>Red shoes</h1><h3>Red shoes fit.</h3><img src="/a"><img src="/b" alt="">
 <a href="/hide">Hidden</a> <a href="/gone">Gone</a> <a href="/private">Private</a></body></html>`)
})
before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

test('page.meta reports skipped heading levels and separates missing from decorative alt', async () => {
  const { data } = await runReport('page.meta', { url: base }, ctx)
  assert.equal(data.title.text, 'Guide to red shoes')
  assert.deepEqual(
    [
      data.headings.h1Count,
      data.headings.skips.length,
      data.images.missingAlt,
      data.images.emptyAlt,
    ],
    [1, 1, 1, 1],
  )
  assert.equal(data.robots.google.noindex, false)
})
test('page.meta respects disallow and handles error HTML', async () => {
  await assert.rejects(
    runReport('page.meta', { url: `${base}/private` }, ctx),
    { code: 'ROBOTS_DISALLOWED' },
  )
  assert.ok(
    (await runReport('page.meta', { url: `${base}/gone` }, ctx)).findings.some(
      (f) => f.code === 'page-http-error',
    ),
  )
})
test('page.social-cards verifies the image signature and marks fallbacks', async () => {
  const { data } = await runReport('page.social-cards', { url: base }, ctx)
  assert.deepEqual(data.image.info, { format: 'png', width: 1200, height: 630 })
  assert.match(data.x.resolved.title.source, /fallback/)
  assert.ok(data.openGraph.missingRequired.includes('og:type'))
})
test('page.social-cards handles a blocked image and a malformed header', async () => {
  const { data } = await runReport(
    'page.social-cards',
    { url: `${base}/restricted` },
    ctx,
  )
  assert.equal(data.image.error, 'ROBOTS_DISALLOWED')
  assert.equal(imageDimensions(Buffer.from('GIF89a')).width, null)
  assert.ok(!requests.includes('/private'))
})
test('page.text counts nonoverlapping phrases within sentence boundaries', async () => {
  const { data } = await runReport('page.text', {
    text: 'Red shoes fit. Red shoes last.',
    keyword: 'red shoes',
  })
  assert.deepEqual(
    [
      data.words,
      data.sentences,
      data.keyword.exactCount,
      data.keyword.exactDensityPct,
    ],
    [6, 2, 2, 66.67],
  )
  assert.equal(analyzeText('Go go go', 'go go').keyword.exactCount, 1)
  assert.equal(
    analyzeText('Next step. Up here.', 'step up').keyword.exactCount,
    0,
  )
  const fetched = await runReport(
    'page.text',
    { url: base, keyword: 'red shoes' },
    ctx,
  )
  assert.equal(fetched.data.placement.h1, true)
})
test('page.text rejects ambiguous input and reports no readable text', async () => {
  await assert.rejects(
    runReport('page.text', { url: base, text: 'sample' }, ctx),
  )
  assert.equal(
    (await runReport('page.text', { text: '...' })).coverage.status,
    'unavailable',
  )
})
test('site.http-headers follows redirects and strips session cookies', async () => {
  const r = await runReport('site.http-headers', { url: `${base}/old` }, ctx)
  assert.deepEqual(
    r.data.detail.chain.map((h) => h.status),
    [301, 200],
  )
  assert.equal(r.data.detail.serverTiming[0].durationMs, 2)
  assert.ok(!JSON.stringify(r).includes('fake-private-value'))
})
test('site.http-headers reports blocked, failed and successful URLs separately', async () => {
  const r = await runReport(
    'site.http-headers',
    { urls: [base, `${base}/private`, `${base}/gone`, base] },
    ctx,
  )
  assert.deepEqual(r.data.bulk.byFinalStatusClass, {
    '2xx': 1,
    '4xx': 1,
    error: 1,
  })
  assert.equal(r.data.bulk.rows[1].error, 'ROBOTS_DISALLOWED')
  assert.ok(!requests.includes('/private'))
})
test('site.sitemap-generate excludes noindex, failures and 404s', async () => {
  const { data } = await runReport('site.sitemap-generate', { url: base }, ctx)
  assert.equal(data.included, 1)
  assert.equal(data.excludedCount, 3)
  assert.match(data.xml, /<lastmod>2026-10-04/)
  assert.doesNotMatch(data.xml, /private|gone|hide/)
})
test('sitemap escapes XML and never invents dates', () => {
  assert.match(buildSitemapXml([{ loc: `${base}/?a=1&b=2` }]), /a=1&amp;b=2/)
  assert.equal(
    pageModifiedDate({
      extras: {
        dates: [{ source: 'meta:modified', value: '2026-02-31' }],
        jsonLd: [],
      },
    }),
    null,
  )
})
const missing = async () => []
const dns = {
  resolve4: async () => ['192.0.2.1'],
  resolve6: missing,
  resolveCname: missing,
  resolveMx: missing,
  resolveNs: missing,
  resolveCaa: missing,
  resolveSoa: async () => null,
  resolveTxt: async (d) =>
    d.startsWith('_dmarc')
      ? [['v=DMARC1; p=reject; rua=mailto:ops@example.com']]
      : d.startsWith('key.')
        ? [['v=DKIM1; p=abc']]
        : d.startsWith('mail.')
          ? [['v=spf1 mx -all']]
          : [['v=spf1 include:', 'mail.example.com -all']],
}
test('site.dns joins split TXT and expands includes', async () => {
  const { data } = await runReport(
    'site.dns',
    { domain: 'example.com', dkimSelectors: ['key'] },
    { dns },
  )
  assert.equal(data.email.spf.totalLookups, 2)
  assert.equal(data.email.dmarc.policy, 'reject')
  assert.equal(data.email.dkim[0].found, true)
})
test('site.dns never diagnoses missing records on timeouts', async () => {
  const r = await runReport(
    'site.dns',
    { domain: 'example.com', dkimSelectors: ['key'] },
    {
      dns: {
        ...dns,
        resolveTxt: async () => {
          throw Object.assign(new Error(), { code: 'ETIMEOUT' })
        },
      },
    },
  )
  assert.equal(r.data.errors.length, 3)
  assert.ok(!r.findings.some((x) => /^(spf|dkim|dmarc)/.test(x.code)))
})
test('site.tls checks actual loopback certificate, host and trust independently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwg-loopback-tls-'))
  const keyfile = join(dir, 'key.pem')
  let credentials
  try {
    const cert = execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-subj',
        '/CN=localhost',
        '-days',
        '1',
        '-keyout',
        keyfile,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    credentials = { cert, key: readFileSync(keyfile) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const service = tls.createServer(credentials, (s) => s.end())
  await new Promise((r) => service.listen(0, '127.0.0.1', r))
  try {
    const r = await runReport(
      'site.tls',
      { host: '127.0.0.1', port: service.address().port },
      ctx,
    )
    assert.equal(r.data.certificate.hostMatches, false)
    assert.equal(r.data.authorized, false)
    assert.ok(r.findings.some((f) => f.code === 'tls-host-mismatch'))
    assert.ok(r.findings.some((f) => f.code === 'tls-untrusted-chain'))
  } finally {
    service.close()
  }
})
test('certificate dates and SAN match are deterministic', () => {
  const cert = {
    subjectaltname: 'DNS:example.com',
    subject: { CN: 'example.com' },
    issuer: { CN: 'issuer' },
    valid_from: '2026-01-01',
    valid_to: '2026-01-08',
  }
  const summary = summarizeCertificate(
    cert,
    'example.com',
    new Date('2026-01-05'),
  )
  assert.equal(summary.daysToExpiry, 3)
  assert.equal(summary.hostMatches, true)
})
for (const [id, params] of Object.entries({
  'site.dns': { domain: '127.0.0.1' },
  'site.tls': { host: 'example.com', port: 0 },
  'page.meta': {},
  'page.social-cards': {},
  'site.sitemap-generate': { url: 'https://example.com', maxPages: 501 },
  'site.http-headers': {},
  'page.text': { text: 'hello', keyword: '!!!' },
}))
  test(`${id} rejects invalid input`, () =>
    assert.rejects(runReport(id, params), { code: 'INVALID_INPUT' }))

test('inbound MX alone cannot establish outbound sending or make missing policies errors', async () => {
  const r = await runReport(
    'site.dns',
    { domain: 'example.com' },
    {
      dns: {
        ...dns,
        resolveTxt: missing,
        resolveMx: async () => [{ priority: 10, exchange: 'mail.example.com' }],
      },
    },
  )
  assert.equal(r.data.email.sendsMail, null)
  assert.equal(r.data.email.hasInboundMx, true)
  for (const code of ['spf-missing', 'dmarc-missing'])
    assert.equal(r.findings.find((f) => f.code === code)?.severity, 'review')
})
