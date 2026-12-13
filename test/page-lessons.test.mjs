import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import tls from 'node:tls'
import { CrawlSession } from '../dist/crawl.js'
import {
  analyzeText,
  countSpfLookups,
  parseSpf,
  runReport,
} from '../dist/index.js'
import { Network } from '../dist/network.js'
import { analyzeMeta } from '../dist/reports/page-meta.js'
import { checkCardImage } from '../dist/reports/page-social.js'
import { analyzeHeaders, parseHsts } from '../dist/reports/site-headers.js'

const url = 'https://shop.test/'
const has = (r, code) => r.findings.some((f) => f.code === code)

test('metadata ignores SVG labels and Link headers match a complete relation in either report', () => {
  const link =
    '</fake>; rel=canonicalized, </x>; xrel="canonical", </trick>; title=";rel=canonical", </yes>; title="a,b"; REL = "alternate canonical"'
  const meta = analyzeMeta(
    '<html><head><title>Shop</title></head><body><svg><title>Cart</title></svg></body></html>',
    url,
    { link },
  )
  assert.equal(meta.title.count, 1)
  assert.deepEqual(meta.canonical.header, [`${url}yes`])
  assert.deepEqual(analyzeHeaders({ link }, url).canonicalLinkHeaders, ['/yes'])
})

test('headers distinguish malformed and disabled policies and require an actual frame directive', () => {
  for (const a of [
    'max-age=',
    'max-age=-1',
    'max-age=1.2',
    'max-age=2;max-age=0',
    'max-age-extra=500',
  ])
    assert.equal(parseHsts(a).maxAge, null)
  assert.equal(parseHsts('max-age="0"').maxAge, 0)
  const missing = (v) =>
    analyzeHeaders({ 'content-security-policy': v }, url).security.missing
  assert.ok(missing('report-uri /frame-ancestors').includes('x-frame-options'))
  assert.ok(
    !missing("default-src 'self'; frame-ancestors 'none'").includes(
      'x-frame-options',
    ),
  )
})

function probe(t, respond) {
  t.mock.method(CrawlSession.prototype, 'beforePage', async () => {})
  t.mock.method(Network.prototype, 'probe', async (u) => respond(u))
}
test('incomplete chains retain the last observed hop without inventing a destination', async (t) => {
  probe(t, (u) => ({
    status: 301,
    headers: u.endsWith('/none') ? {} : { location: u === url ? url : `${u}x` },
  }))
  const r = await runReport('site.http-headers', {
    url,
    urls: [`${url}none`, `${url}next`],
  })
  assert.equal(r.data.detail.error, 'REDIRECT_LOOP')
  assert.equal(r.data.detail.finalStatus, null)
  assert.equal(r.data.detail.chain.at(-1).status, 301)
  assert.deepEqual(r.data.bulk.byFinalStatusClass, { error: 2 })
  assert.deepEqual(
    r.data.bulk.rows.map((x) => x.error),
    ['REDIRECT_NO_LOCATION', 'REDIRECT_LIMIT'],
  )
  assert.ok(!has(r, 'redirect-chain-multi'))
  assert.ok(!has(r, 'hsts-missing'))
})
test('TLS distinguishes working upgrades, loops, target failures, future dates and name mismatches', async (t) => {
  t.mock.method(tls, 'connect', () => {
    const socket = Object.assign(new EventEmitter(), {
      authorized: false,
      authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID',
      getPeerCertificate: () => ({
        subject: { CN: 'other.test' },
        issuer: { CN: 'test CA' },
        subjectaltname: 'DNS:other.test',
        valid_from: '2026-12-11',
        valid_to: '2026-12-24',
      }),
      getCipher: () => null,
      getProtocol: () => 'TLSv1.3',
      end: () => {},
    })
    queueMicrotask(() => socket.emit('secureConnect'))
    return socket
  })
  let status = 301
  probe(t, (u) =>
    u.startsWith('http:') || status === 301
      ? { status: 301, headers: { location: 'https://127.0.0.1/' } }
      : { status, headers: {} },
  )
  const run = () =>
    runReport(
      'site.tls',
      { host: '127.0.0.1' },
      {
        network: { allowPrivate: true },
        now: new Date('2026-12-10T00:00:00Z'),
      },
    )
  const loop = await run()
  assert.equal(loop.data.httpRedirect.endsOnHttps, null)
  assert.equal(loop.data.httpRedirect.error, 'REDIRECT_LOOP')
  assert.ok(has(loop, 'tls-host-mismatch') && !has(loop, 'tls-untrusted-chain'))
  assert.ok(has(loop, 'tls-not-yet-valid') && has(loop, 'tls-expiring-soon'))
  status = 404
  const broken = await run()
  assert.ok(
    has(broken, 'http-redirect-target-error') &&
      !has(broken, 'http-not-redirected'),
  )
  status = 200
  assert.equal((await run()).data.httpRedirect.endsOnHttps, true)
})
test('SPF counts CIDR mechanisms but skips unreachable includes and inactive redirects', async () => {
  const record =
    'v=spf1 redirect=unused.test a/24 mx//64 include:mail.test -all include:unused.test'
  const r = await countSpfLookups(
    'shop.test',
    async (d) => {
      assert.equal(d, 'mail.test')
      return ['v=spf1 a/24//64 mx -all']
    },
    record,
  )
  assert.equal(parseSpf(record).directLookups, 3)
  assert.equal(r.total, 5)
  assert.deepEqual(r.errors, [])
})
test('error pages cannot trigger editorial recommendations or external image requests', async (t) => {
  const html = t.mock.method(CrawlSession.prototype, 'html', async () => ({
    url,
    status: 404,
    headers: {},
    redirects: [],
    body: '<html><head><meta property="og:image" content="/card.png"></head><body>Lost page.</body></html>',
  }))
  const prefix = t.mock.method(Network.prototype, 'prefix', async () => {
    throw Error('no')
  })
  for (const rid of ['page.text', 'page.social-cards']) {
    const r = await runReport(rid, { url })
    assert.equal(r.coverage.status, 'unavailable')
    assert.deepEqual(
      r.findings.map((f) => f.code),
      ['page-http-error'],
    )
  }
  html.mock.mockImplementation(async () => ({
    url,
    status: 200,
    body: '<html><head><meta property="og:image" content="data:test"></head></html>',
  }))
  assert.ok(
    has(await runReport('page.social-cards', { url }), 'social-image-invalid'),
  )
  assert.equal(prefix.mock.callCount(), 0)
})
test('image size includes exact five MiB boundary and aspect tolerates an exact 10 percent deviation', () => {
  const flags = checkCardImage(
    {
      url,
      status: 200,
      contentType: 'image/png',
      bytes: 5 * 1024 * 1024,
      info: { width: 1100, height: 500, format: 'png' },
    },
    'summary_large_image',
    url,
  )
  assert.deepEqual(
    flags.map((f) => f.code),
    ['social-image-heavy'],
  )
})
test('passive voice samples stay bounded while counts include all matches', () => {
  const r = analyzeText('It was sent. '.repeat(75))
  assert.equal(r.passiveVoice.count, 75)
  assert.equal(r.passiveVoice.examples.length, 10)
})
