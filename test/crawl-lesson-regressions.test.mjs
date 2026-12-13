import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setRenderer } from '../dist/browser.js'
import { runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'

const base = 'https://parts.example'
const url = `${base}/`
const link = (path, label = 'Open') => `<a href="${path}">${label}</a>`
const html = (content, head = '') =>
  `<!doctype html><html lang="en"><head>${head}</head><body>${content}</body></html>`

function fixture(t, pages, seeds = []) {
  const requests = []
  t.mock.method(Network.prototype, 'once', async function (input) {
    this.requests++
    requests.push(input)
    const { pathname } = new URL(input)
    const [body, type, status = 200] =
      pathname === '/robots.txt'
        ? [
            `User-agent: *\nDisallow: /private/\n${seeds.length ? `Sitemap: ${base}/sitemap.xml` : ''}`,
            'text/plain',
          ]
        : pathname === '/sitemap.xml'
          ? [
              `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${seeds.map((path) => `<url><loc>${base}${path}</loc></url>`).join('')}</urlset>`,
              'application/xml',
            ]
          : (pages[pathname] ?? [html('Missing'), 'text/html', 404])
    const bytes = Buffer.byteLength(body)
    this.bytes += bytes
    return {
      url: input,
      headers: { 'content-type': type ?? 'text/html' },
      bytes,
      body,
      status,
    }
  })
  return requests
}

test('template audit honors maxDepth zero without sitemap seeding, then groups only the fetched siblings', async (t) => {
  const shared =
    '<title>Wheel size</title><meta name="description" content="Choose a wheel size">'
  const words = 'Measure the fork clearance before fitting a larger wheel.'
  const requests = fixture(t, {
    '/': [
      html(link('/wheels/red') + link('/wheels/blue') + link('/wheels/green')),
    ],
    '/wheels/red': [html(words, shared)],
    '/wheels/blue': [html(words, shared)],
    '/wheels/green': [
      html(
        'The green hub fits a twelve millimetre axle and includes two spacers.',
        '<title>Green hub</title><link rel="canonical" href="/wheels/green">',
      ),
    ],
  })
  const run = (maxDepth) =>
    runReport('site.template-audit', {
      url,
      seedSitemaps: false,
      maxDepth,
      thinWords: 10,
    })
  const shallow = await run(0)
  assert.equal(shallow.data.pagesCrawled, 1)
  assert.deepEqual(requests, [`${base}/robots.txt`, url])
  assert.equal(shallow.data.templates.length, 0)
  const full = await run(1)
  assert.equal(full.data.pagesCrawled, 4)
  const group = full.data.templates[0]
  assert.equal(group.pattern, '/wheels/*')
  assert.equal(group.nearDuplicatePairs, 1)
  assert.equal(group.duplicateTitleGroups, 1)
  assert.equal(group.duplicateDescriptionGroups, 1)
  assert.equal(group.missingCanonical, 2)
  assert.equal(group.thinPages, 2)
  assert.equal(group.medianWords, 9)
})

test('render comparison counts internal links on each requested origin including explicit second-host URLs', async (t) => {
  const other = 'https://docs.example/'
  const page = `${other}setup`
  const wordList = (n) =>
    Array.from({ length: n }, (_, i) => `step${i}`).join(' ')
  const links = (n) =>
    Array.from({ length: n }, (_, i) => link(`/part-${i}`)).join(' ')
  const shell = (n, w) =>
    html(`<p>${wordList(w)}</p> ${links(n)} ${link(url, 'Shop')}`)
  fixture(t, {
    '/': [html(link('/manual'))],
    '/setup': [shell(1, 18)],
    '/support': [shell(1, 73)],
  })
  setRenderer(async () => ({
    async render(href) {
      return {
        url: href,
        finalUrl: href,
        status: 200,
        html:
          href === url
            ? html(link('/manual'))
            : href === page
              ? shell(6, 193)
              : shell(5, 144),
        requests: 1,
        blockedRequests: 0,
        timeMs: 1,
      }
    },
    async close() {},
  }))
  t.after(() => setRenderer(undefined))
  const result = await runReport(
    'site.render-compare',
    { url, urls: [url, page, `${other}support`], maxPages: 3 },
    { network: { allowPrivate: true } },
  )
  const [main, setup, support] = result.data.pages
  assert.equal(main.raw.internalLinks, 1)
  assert.equal(setup.rendered.internalLinks, 6)
  assert.equal(setup.raw.internalLinks, 1)
  assert.equal(setup.linksOnlyRendered.count, 5)
  assert.equal(setup.raw.wordCount, 20)
  assert.equal(setup.rendered.wordCount, 200)
  assert.equal(setup.rawWordShare, 0.1)
  assert.equal(
    result.findings.find((f) => f.code === 'js-dependent-content').severity,
    'error',
  )
  assert.deepEqual(
    result.findings.filter((f) => f.code === 'js-only-links').map((f) => f.url),
    [page],
  )
  assert.equal(support.linksOnlyRendered.count, 4)
  assert.equal(support.rendered.wordCount, 150)
  assert.equal(
    result.findings.some((f) => f.url === `${other}support`),
    false,
  )
})

test('bounded catalog crawl separates blocked attempts, duplicate title rows, depth exclusions and sitemap-only pages', async (t) => {
  const head = '<title>Choose a size</title>'
  fixture(
    t,
    {
      '/': [
        html(
          `${link('/small/') + link('/large/') + link('/private/cart/')}<a href="/preview/" rel="nofollow">Preview</a>`,
        ),
      ],
      '/small/': [html(link('/fit/'), head)],
      '/large/': [html('Size chart', head)],
      '/fit/': [html('Fit')],
      '/returns/': [html('Policy')],
    },
    ['/returns/'],
  )
  const shallow = await runReport('site.crawl', {
    url,
    maxPages: 4,
    maxDepth: 1,
    seedSitemaps: false,
  })
  assert.deepEqual(
    [
      shallow.data.discovered,
      shallow.data.attempted,
      shallow.data.pages.length,
      shallow.data.remaining,
    ],
    [4, 4, 3, 0],
  )
  assert.equal(shallow.data.failures[0].code, 'ROBOTS_DISALLOWED')
  assert.ok(shallow.coverage.reasons.includes('Depth limit excluded links.'))
  assert.equal(
    shallow.findings.filter((f) => f.code === 'duplicate-title').length,
    2,
  )
  const seeded = await runReport('site.crawl', {
    url,
    maxPages: 6,
    maxDepth: 2,
    seedSitemaps: true,
  })
  assert.deepEqual(
    [
      seeded.data.sitemapSeeds.urls,
      seeded.data.attempted,
      seeded.data.pages.length,
    ],
    [1, 6, 5],
  )
  assert.ok(seeded.data.pages.some((p) => p.url === `${base}/fit/`))
  assert.ok(seeded.data.pages.some((p) => p.url === `${base}/returns/`))
})

test('watch keeps incomplete visits separate from a changed directive and a matched error URL', async (t) => {
  const pages = {
    '/': [html(link('/sale/') + link('/shop/'))],
    '/sale/': [html('Sale')],
    '/shop/': [html('Shop')],
  }
  fixture(t, pages)
  const saved = new Map()
  const store = {
    write: async (id, r) => saved.set(id, r),
    read: async (id) => saved.get(id),
    ids: async (prefix) =>
      [...saved.keys()].filter((k) => k.startsWith(prefix)),
  }
  const run = (maxPages) =>
    runReport(
      'site.crawl-watch',
      { url, maxPages, maxDepth: 1, seedSitemaps: false },
      { store },
    )
  const before = await run(3)
  assert.ok(before.data.savedAs)
  assert.equal(before.data.diff, null)
  pages['/sale/'] = [html('Sale', '<meta name="robots" content="noindex">')]
  pages['/shop/'] = [html('Shop'), 'text/html', 404]
  const after = await run(3)
  assert.equal(after.data.previous, before.data.savedAs)
  assert.deepEqual(
    after.data.diff.changes.map((c) => c.field),
    ['indexable', 'status'],
  )
  assert.ok(after.findings.some((f) => f.code === 'noindex-added'))
  assert.ok(after.findings.some((f) => f.code === 'status-regressed'))
  const limited = await run(1)
  assert.equal(limited.data.previous, after.data.savedAs)
  assert.equal(limited.data.current.coverage, 'partial')
  assert.equal(limited.data.diff.removedPages.length, 2)
  assert.ok(limited.data.savedAs)
})

test('canonical chains, opposing preferences and noindex targets have different evidence even with a live target', async (t) => {
  const canonical = (p, extra = '') => [
    html('Catalog', `<link rel="canonical" href="${p}">${extra}`),
  ]
  const pages = {
    '/old/': canonical('/alias/'),
    '/alias/': canonical('/new/'),
    '/new/': canonical('/new/', '<meta name="robots" content="noindex">'),
    '/left/': canonical('/right/'),
    '/right/': canonical('/left/'),
  }
  fixture(t, pages)
  const result = await runReport('site.canonicals', {
    urls: Object.keys(pages).map((p) => base + p),
    maxTargets: 0,
  })
  assert.deepEqual(result.data.counts, { chain: 1, other: 1, self: 1, loop: 2 })
  assert.ok(
    result.findings.some(
      (f) => f.code === 'canonical-to-noindex' && f.url === `${base}/alias/`,
    ),
  )
  assert.ok(
    result.findings.some(
      (f) => f.code === 'canonical-to-noindex' && f.url === `${base}/new/`,
    ),
  )
  const narrow = await runReport('site.canonicals', {
    urls: [`${base}/old/`],
    maxTargets: 0,
  })
  assert.equal(narrow.data.pages[0].status, 'other')
  assert.ok(narrow.coverage.reasons.some((r) => r.includes('Probed 0 of 1')))
})

test('internal links distinguish repeated anchors from source pages and partial orphan candidates', async (t) => {
  fixture(
    t,
    {
      '/': [
        html(link('/repair/', 'Read more') + link('/repair/', 'Read more')),
      ],
      '/repair/': [html(link('/kit/', 'Patch kit'))],
      '/kit/': [html('Kit')],
      '/sizes/': [html('Sizes')],
    },
    ['/sizes/', '/kit/'],
  )
  const run = (maxPages) =>
    runReport('site.internal-links', {
      url,
      maxPages,
      maxDepth: 3,
      seedSitemaps: true,
    })
  const limited = await run(3)
  assert.equal(limited.data.orphansConfirmed, false)
  assert.equal(limited.data.orphans.length, 2)
  assert.equal(
    limited.findings.some((f) => f.code === 'orphan-page'),
    false,
  )
  const full = await run(4)
  assert.equal(full.data.orphansConfirmed, true)
  assert.deepEqual(full.data.orphans, [`${base}/sizes/`])
  const repair = full.data.pages.find((p) => p.url === `${base}/repair/`)
  assert.equal(repair.inlinks, 1)
  assert.deepEqual(repair.topAnchors, [{ text: 'read more', count: 2 }])
  assert.equal(full.data.summary.genericAnchors, 2)
  assert.equal(full.data.summary.internalLinks, 3)
  assert.equal(full.data.pages.find((p) => p.url === `${base}/kit/`).depth, 2)
  assert.equal(full.data.summary.unreachable, 1)
})
