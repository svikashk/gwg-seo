import assert from 'node:assert/strict'
import test from 'node:test'
import { CrawlSession } from '../dist/crawl.js'
import { runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'
import { hreflangProblem } from '../dist/reports/deep-site-hreflang.js'

const one = 'https://shop.test/one/'
const two = 'https://shop.test/two/'

test('site.hreflang rejects aliases, historic regions and pseudo-locales without rejecting script codes', () => {
  for (const code of [
    'en-UK',
    'en-ZZ',
    'en-XA',
    'en-UN',
    'en-AN',
    'en-SU',
    'en-EU',
    'en-QO',
    'en-419',
    'iw-IL',
  ]) {
    assert.ok(hreflangProblem(code), code)
  }
  for (const code of [
    'EN-gb',
    'uk-UA',
    'zh-Hant-TW',
    'sr-Latn-RS',
    'he-IL',
    'x-default',
    'fr',
    'es-MX',
  ]) {
    assert.equal(hreflangProblem(code), '', code)
  }
})

function scenario(t, own, back) {
  const byUrl = new Map([
    [one, [...own.map((label) => [label, one]), ['fr', two]]],
    [two, [['fr', two], ...back.map((label) => [label, one])]],
  ])
  t.mock.method(CrawlSession.prototype, 'page', async (url) => ({
    url,
    status: 200,
    canonicals: [url],
    robots: [],
    redirects: [],
    hreflang: byUrl.get(url).map(([language, url]) => ({ language, url })),
  }))
  const xml = [...byUrl]
    .map(
      ([loc, alternates]) =>
        `<url><loc>${loc}</loc>${alternates.map(([language, href]) => `<xhtml:link rel="alternate" hreflang="${language}" href="${href}"/>`).join('')}</url>`,
    )
    .join('')
  t.mock.method(Network.prototype, 'get', async (url) =>
    url.endsWith('/robots.txt')
      ? {
          status: 200,
          url,
          headers: { 'content-type': 'text/plain' },
          body: 'User-agent: *\nAllow: /',
        }
      : {
          status: 200,
          url,
          body: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${xml}</urlset>`,
        },
  )
  return runReport('site.hreflang', {
    urls: [one, two],
    maxTargets: 0,
    sitemap: 'https://shop.test/map.xml',
  })
}

for (const [own, back, expected] of [
  [['en-GB'], ['de'], 'hreflang-return-mismatch'],
  [['en-GB', 'x-default'], ['x-default'], 'hreflang-return-mismatch'],
  [['en', 'en-GB'], ['en-AU'], 'hreflang-return-mismatch'],
  [['en-GB'], [], 'hreflang-no-return'],
  [['en', 'en-GB'], ['EN-gb'], null],
  [['x-default'], ['en'], null],
  [['en-ZZ'], ['en'], null],
  [[], ['en'], null],
]) {
  test(`site.hreflang HTML and sitemap self labels ${own} with return labels ${back}`, async (t) => {
    const r = await scenario(t, own, back)
    assert.equal(r.data.sitemapUrlsAnnotated, 2)
    assert.equal(r.data.pagesFetched, 2)
    const affected = r.findings.filter(
      (f) => f.url === one && /return/.test(f.code),
    )
    assert.deepEqual(
      affected.map((f) => f.code),
      expected ? [expected, expected] : [],
    )
    if (expected === 'hreflang-return-mismatch') {
      assert.ok(affected.every((f) => f.severity === 'review'))
      assert.ok(affected.some((f) => f.observation.startsWith('HTML ')))
      assert.ok(affected.some((f) => f.observation.startsWith('Sitemap ')))
    }
  })
}

test('live HTML and sitemap checks inspect both conflicting destinations and suppress truncated sitemap negatives', async (t) => {
  const three = 'https://shop.test/three/'
  const links = [
    ['en', one],
    ['fr', two],
    ['fr', three],
  ]
  t.mock.method(CrawlSession.prototype, 'page', async (url) => ({
    url,
    status: 200,
    canonicals: [url],
    robots: [],
    redirects: [],
    hreflang: (url === one
      ? links
      : [['fr', url], ...(url === three ? [['en', one]] : [])]
    ).map(([language, url]) => ({ language, url })),
  }))
  const xml = (url, rows) =>
    `<url><loc>${url}</loc>${rows.map(([label, target]) => `<xhtml:link rel="alternate" hreflang="${label}" href="${target}"/>`).join('')}</url>`
  const body = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${xml(one, links)}${xml(two, [['fr', two]])}${xml(three, [...Array.from({ length: 100 }, () => ['fr', three]), ['en', one]])}</urlset>`
  t.mock.method(Network.prototype, 'get', async (url) => ({
    url,
    status: 200,
    headers: {},
    body: url.endsWith('robots.txt') ? 'User-agent: *\nAllow: /' : body,
  }))
  const r = await runReport('site.hreflang', {
    urls: [one, two, three],
    maxTargets: 0,
    sitemap: 'https://shop.test/map.xml',
  })
  assert.equal(r.data.pages.find((p) => p.url === one).alternates.length, 3)
  const missing = r.findings.filter(
    (f) => f.url === one && f.code === 'hreflang-no-return',
  )
  assert.equal(missing.length, 2)
  assert.ok(missing.every((f) => f.observation.includes(two)))
  assert.ok(r.data.sitemapReturnTargetsSample.includes(three))
  assert.ok(r.coverage.reasons.some((s) => s.includes('100 per entry')))
})
