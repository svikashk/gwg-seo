import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseRedirectMap, runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'
import { Prober } from '../dist/reports/technical-links.js'

const base = 'https://www.example.com'
const crawlId = 'crawl-001122334455-1-a'
function mock(t, body = () => '') {
  t.mock.method(Network.prototype, 'get', async (url) => {
    const path = new URL(url).pathname
    const redirected = path === '/moved/'
    return {
      url: redirected ? `${base}/else/` : url,
      status: path === '/gone/' ? 404 : path === '/denied/' ? 429 : 200,
      headers: {
        'content-type':
          path === '/robots.txt'
            ? 'text/plain'
            : path === '/file/'
              ? 'application/pdf'
              : 'text/html',
      },
      body: path === '/robots.txt' ? 'User-agent: *\nAllow: /' : body(path),
      bytes: 0,
      redirects: redirected ? [{ url, status: 301 }] : [],
    }
  })
  t.mock.method(Prober.prototype, 'hop', async (target) => {
    const path = new URL(target).pathname
    const old = path.startsWith('/old/')
    const [status, outcome] =
      path === '/blocked/'
        ? [403, 'blocked']
        : path === '/timeout/'
          ? [0, 'unverified']
          : path === '/empty/'
            ? [204, 'ok']
            : path === '/dead/'
              ? [404, 'broken']
              : old
                ? [301, 'redirect']
                : [200, 'ok']
    return {
      status,
      outcome,
      target,
      location: old ? target.replace('/old/', '/') : '',
    }
  })
}
const snapshot = {
  store: {
    read: async () => ({
      kind: 'gwg-crawl',
      pages: [
        {
          url: `${base}/old/gone/`,
          status: 200,
          indexable: true,
          title: 'One',
        },
      ],
    }),
  },
}
test('migration map rejects bad or credentialed first rows and preserves relative targets', () => {
  const map = parseRedirectMap(
    'invalid,/new/\nhttps://a:b@example.com/,/new/\nhttps://example.com/,https://name@example.com/\nhttps://example.com/old/,/new/',
  )
  assert.deepEqual(
    map.rejected.map((r) => r.line),
    [1, 2, 3],
  )
  assert.deepEqual(map.rows, [
    {
      line: 4,
      oldUrl: 'https://example.com/old/',
      newUrl: 'https://example.com/new/',
    },
  ])
})
test('migration plan keeps unchanged URLs out of redirects and refuses credentials', async () => {
  const data = (
    await runReport('site.migration-plan', {
      oldUrls: [`${base}/pricing/#plans`],
      newUrls: [`${base}/pricing/`],
    })
  ).data
  assert.deepEqual(data.unchanged, [`${base}/pricing/`])
  assert.deepEqual(data.unmatchedNew, [])
  assert.equal(data.csv, 'old_url,new_url')
  await assert.rejects(
    runReport('site.migration-plan', {
      oldUrls: ['https://user:pass@example.com/'],
      newUrls: [`${base}/`],
    }),
    { code: 'INVALID_URL' },
  )
})
test('migration verification checks destination HTML even after a successful HEAD', async (t) => {
  mock(t, (path) =>
    path === '/blank/'
      ? '<h1>Unmarked</h1>'
      : `<link rel="canonical" href="${path}">`,
  )
  const csv = [
    'good',
    'empty',
    'blocked',
    'gone',
    'denied',
    'moved',
    'file',
    'blank',
  ]
    .map((p) => `${base}/old/${p}/,/${p}/`)
    .join('\n')
  const { data } = await runReport('site.migration-check', { csv })
  const [good, empty, blocked, gone, denied, moved, file, blank] = data.results
  assert.equal(good.outcome, 'ok')
  assert.equal(empty.issues[0], 'migration-target-error')
  assert.equal(gone.finalStatus, 200)
  assert.equal(gone.htmlStatus, 404)
  assert.equal(gone.indexable, null)
  assert.equal(gone.issues[0], 'migration-target-error')
  for (const row of [blocked, denied, moved, file]) {
    assert.equal(row.outcome, 'unverified')
    assert.equal(row.indexable, null)
    assert.deepEqual(row.issues, ['migration-unverified'])
  }
  assert.equal(blank.issues[0], 'migration-canonical-count')
  assert.equal(data.summary.unmappedOldUrls, null)
})
test('incomplete migration maps cannot prove old pages were overlooked', async (t) => {
  mock(t)
  const prefix = `old_url,new_url\n${base}/old/good/,/good/\n`
  for (const [last, maxRows] of [
    [`${base}/old/gone/,/gone/`, 1],
    ['bad,new', 3],
  ]) {
    const r = await runReport(
      'site.migration-check',
      { csv: prefix + last, crawlId, maxRows },
      snapshot,
    )
    assert.equal(r.data.summary.unmappedChecked, false)
    assert.equal(r.data.summary.unmappedOldUrls, null)
    assert.equal(
      r.findings.some((f) => f.code === 'migration-unmapped-url'),
      false,
    )
  }
  const r = await runReport(
    'site.migration-check',
    { csv: prefix, crawlId },
    snapshot,
  )
  assert.equal(r.data.summary.unmappedOldUrls, 1)
})
test('link checks distinguish blocked, unverified, and unattempted targets from known results', async (t) => {
  mock(t, () =>
    ['blocked', 'dead', 'timeout', 'unused']
      .map((p) => `<a href="/${p}/">${p}</a>`)
      .join(''),
  )
  const { data } = await runReport('site.link-check', {
    url: `${base}/`,
    maxPages: 1,
    maxTargets: 3,
    seedSitemaps: false,
  })
  assert.equal(data.uniqueTargets, 4)
  assert.equal(data.attempted, 3)
  assert.equal(data.verified, 1)
  assert.equal(data.unattempted, 1)
  assert.equal(data.counts.broken, 1)
  assert.equal(data.counts.blocked, 1)
  assert.equal(data.counts.unverified, 1)
})

test('link suggestions exclude unrelated pairs, deduplicate aliases and mark cross-origin recommendations', async (t) => {
  mock(t, (path) =>
    path === '/blank/'
      ? '<h1>Different</h1>'
      : '<h1>Seat pricing</h1><p>Monthly seat pricing</p>',
  )
  const { data } = await runReport('site.link-suggestions', {
    urls: [
      `${base}/else/`,
      `${base}/moved/`,
      `${base}/seat/`,
      `${base}/blank/`,
      'https://docs.example.com/seat/',
    ],
    minScore: 0,
  })
  assert.equal(data.pagesCompared, 4)
  assert.equal(data.candidates, 2)
  assert.equal(data.crossOriginCandidates, 4)
  assert.equal(data.crossOriginSuggestions.length, 4)
  for (const s of data.suggestions) {
    assert.ok(s.score > 0)
    assert.equal(new URL(s.source).origin, new URL(s.target).origin)
    assert.notEqual(s.source, s.target)
  }
})

test('schema matching requires price evidence and respects an explicit local currency', async (t) => {
  const ld = {
    '@type': 'Product',
    name: 'Model 49',
    offers: { '@type': 'Offer', price: 49, priceCurrency: 'USD' },
  }
  const prices = {
    '/a': '<span style="display : none">USD 49</span>',
    '/b': '$49 CAD',
    '/c': 'USD 49',
    '/d': '$49',
  }
  mock(
    t,
    (p) =>
      `<html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body><h1>Model 49</h1><p>${prices[p]}</p></body></html>`,
  )
  const { data } = await runReport('site.schema-match', {
    urls: Object.keys(prices).map((p) => `${base}${p}`),
  })
  assert.deepEqual(
    data.pages.map((p) => p.claimsVisible),
    [1, 1, 2, 2],
  )
  assert.match(
    data.pages[3].claims.find((c) => c.property === 'offers.price').note,
    /ambiguous/,
  )
})
test('generated facts omit hidden descendants, scripts, unrelated footnotes and conflicting prices', async (t) => {
  mock(
    t,
    () => `<html><head><meta property="og:site_name" content="Birch"></head><body><article><h1>Flask<span hidden>Private</span></h1>
 <span class="price">USD 40</span><span class="price">USD 45</span>
 <h2>Wash?</h2><p>Yes.<span aria-hidden="true">Never</span></p><script>secret</script><h2>Refill?</h2><p>Always.</p></article>
 <footer><a hidden href="https://github.com/never">hidden</a></footer></body></html>`,
  )
  const { data } = await runReport('site.schema-generate', {
    urls: [`${base}/article/`],
  })
  const page = data.pages[0]
  assert.doesNotMatch(
    JSON.stringify(page.jsonLd),
    /secret|private|never|Product/i,
  )
  assert.equal(
    page.entities.find((e) => e.type === 'FAQPage').jsonLd.mainEntity[0]
      .acceptedAnswer.text,
    'Yes.',
  )
  assert.match(page.notes.join(' '), /multiple prices/i)
})
test('schema validation rejects invalid dates and empty required objects and handles unknown names safely', async (t) => {
  const ld = {
    '@context': 'https://schema.org.example/',
    '@graph': [
      {
        '@type': 'Event',
        name: 'Meetup',
        startDate: '2025-02-29',
        location: {},
      },
      { '@type': 'constructor' },
      { '@type': 'Offer' },
      {
        '@type': 'Product',
        name: 'Bottle',
        offers: { '@type': 'Offer', price: 0 },
      },
    ],
  }
  mock(
    t,
    () =>
      `<html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body><p>Example</p></body></html>`,
  )
  const r = await runReport('site.schema-validate', {
    urls: [`${base}/event/`],
  })
  assert.equal(r.data.types.Event.errors, 2)
  assert.equal(r.data.types.Offer.errors, 0)
  assert.deepEqual(r.data.unvalidatedTypes, ['Offer', 'constructor'])
  assert.ok(r.findings.some((f) => f.code === 'schema-context-missing'))
  assert.ok(
    r.data.pages[0].entities.some(
      (e) => e.type === 'Offer' && e.warnings.length > 0,
    ),
  )
})
