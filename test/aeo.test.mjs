import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { analyzeBingCitations, listReports, runReport } from '../dist/index.js'

let server, empty, base, emptyBase, dir
const now = new Date('2026-12-13T00:00:00Z')
const ctx = { network: { allowPrivate: true }, now }
const page = (head, body) =>
  `<!doctype html><html lang="en"><head>${head}</head><body>${body}</body></html>`
const ld = (value) =>
  `<script type="application/ld+json">${JSON.stringify(value)}</script>`

const GOOD = page(
  `<title>What is Acme?</title>${ld({
    '@type': 'Article',
    headline: 'What is Acme?',
    datePublished: '2026-11-01',
    dateModified: '2026-11-01',
    author: { '@type': 'Person', name: 'Jane Doe' },
  })}`,
  `<main><h1>What is Acme?</h1>
  <p class="byline">By Jane Doe, <time datetime="2026-11-01">November 1, 2026</time></p>
  <p>Acme is a pricing tool that helps small teams plan budgets. It costs $10 per month and launched in 2024.</p>
  <h2>How does Acme work?</h2>
  <p>Acme imports your invoices every night and groups spending into 12 categories so finance teams can review one page instead of many spreadsheets.</p>
  <h2>Why use Acme?</h2>
  <p>According to <a href="https://example.org/study">a 2025 study</a>, teams that review budgets weekly save 6 hours per month on reporting work.</p>
  <ul><li>Weekly budget reviews</li><li>Invoice import</li></ul>
  </main>`,
)
const THIN = page(
  '<title>Acme</title>',
  `<main><h1>Acme</h1><p>${'word '.repeat(120)}</p></main>`,
)

function serve(routes) {
  return createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const r = routes(path)
    if (!r) {
      res.writeHead(404, { 'Content-Type': 'text/html' })
      return res.end(page('<title>404</title>', '<h1>Not found</h1>'))
    }
    res.writeHead(r.status ?? 200, {
      'Content-Type': r.type ?? 'text/html; charset=utf-8',
      ...(r.headers ?? {}),
    })
    res.end(r.body ?? '')
  })
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gwg-aeo-'))
  server = serve((path) => {
    const html = (body) => ({ body })
    switch (path) {
      case '/robots.txt':
        return {
          type: 'text/plain',
          body: `User-agent: *\nAllow: /\n\nSitemap: ${base}/sitemap.xml`,
        }
      case '/sitemap.xml':
        return {
          type: 'application/xml',
          body: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[
            '/',
            '/blog/a',
            '/blog/b',
            '/docs/x',
            '/docs/y',
            '/docs/z',
            '/pricing',
          ]
            .map((p) => `<url><loc>${base}${p}</loc></url>`)
            .join('')}</urlset>`,
        }
      case '/llms.txt':
        return {
          type: 'text/plain',
          body: `# Acme\n\n> Acme builds pricing tools.\n\n## Blog\n\n- [A](/blog/a)\n- [B](/blog/b.md): markdown copy\n- [Old](/old)\n- [Moved](/moved)\n- [Elsewhere](https://other.example/x)\n\n## Main\n\n- [Home](/)\n`,
        }
      case '/blog/b.md':
        return { type: 'text/markdown', body: '# B' }
      case '/moved':
        return { status: 301, headers: { Location: '/pricing' } }
      case '/':
      case '/blog/a':
      case '/pricing':
        return html(page('<title>Page</title>', '<h1>Page</h1>'))
      case '/good':
        return html(GOOD)
      case '/thin':
        return html(THIN)
      case '/product':
        return html(
          page(
            `<title>Acme Widget</title>${ld({
              '@type': 'Product',
              name: 'Acme Widget',
              offers: {
                '@type': 'Offer',
                price: '1299.00',
                priceCurrency: 'USD',
                availability: 'https://schema.org/InStock',
              },
              aggregateRating: { ratingValue: '4.6', reviewCount: '1024' },
            })}`,
            '<h1>Acme Widget</h1><p>Price: $1,299.00</p><p>In stock</p><p>Rated 4.6 from 1,024 reviews</p>',
          ),
        )
      case '/product-bad':
        return html(
          page(
            `<title>Acme Gadget</title>${ld({
              '@type': 'Product',
              name: 'Acme Gadget',
              offers: {
                '@type': 'Offer',
                price: '49.99',
                priceCurrency: 'USD',
                availability: 'https://schema.org/InStock',
              },
            })}`,
            '<h1>Acme Gadget</h1><p>Now $59.99</p><p>Sold out</p>',
          ),
        )
      case '/article':
        return html(
          page(
            `<title>Pricing</title>${ld({
              '@context': 'https://schema.org',
              '@graph': [
                {
                  '@type': 'Article',
                  headline: 'How Acme prices widgets',
                  author: { '@type': 'Person', name: 'Jane Doe' },
                  datePublished: '2026-11-01',
                  dateModified: '2026-10-01',
                },
                {
                  '@type': 'FAQPage',
                  mainEntity: [
                    {
                      '@type': 'Question',
                      name: 'What does Acme cost?',
                      acceptedAnswer: {
                        '@type': 'Answer',
                        text: 'Plans start at 10 dollars per month.',
                      },
                    },
                    {
                      '@type': 'Question',
                      name: 'Is there a free trial?',
                      acceptedAnswer: { '@type': 'Answer', text: 'Yes.' },
                    },
                  ],
                },
              ],
            })}`,
            '<h1>How Acme prices widgets</h1><p>By Jane Doe, November 1, 2026</p><h2>What does Acme cost?</h2><p>Plans start at 10 dollars per month.</p>',
          ),
        )
      case '/future':
        return html(
          page(
            `<title>Soon</title>${ld({ '@type': 'Article', headline: 'Soon', datePublished: '2027-05-01' })}`,
            '<h1>Soon</h1>',
          ),
        )
      case '/plain':
        return html(page('<title>Plain</title>', '<h1>Plain</h1>'))
      default:
        return undefined
    }
  })
  empty = serve((path) =>
    path === '/robots.txt'
      ? { type: 'text/plain', body: 'User-agent: *\nAllow: /' }
      : undefined,
  )
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => empty.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  emptyBase = `http://127.0.0.1:${empty.address().port}`
})
after(async () => {
  server.close()
  empty.close()
  await rm(dir, { recursive: true, force: true })
})

test('catalog lists the AEO reports with requirements', () => {
  const all = new Map(listReports().map((r) => [r.id, r]))
  assert.deepEqual(all.get('ai.bing-citations').requires, ['local-file'])
  for (const id of [
    'site.schema-match',
    'ai.citation-readiness',
    'ai.llms-coverage',
    'ai.answer-compare',
  ])
    assert.deepEqual(all.get(id).requires, ['web'], id)
  assert.equal(all.get('site.schema-match').category, 'site')
})

// ---------------------------------------------------------------- bing citations
const day = (n) => `2026-11-${String(n).padStart(2, '0')}`
const CSV = [
  '﻿"Cited URL","Times Cited","Date","Grounding Query"',
  `https://acme.example/a,10,${day(17)},acme pricing`,
  `https://acme.example/a,10,${day(20)},acme pricing`,
  `https://acme.example/b,5,${day(18)},acme vs rival`,
  `https://acme.example/c,1,${day(19)},"quoted, query"`,
  `https://acme.example/a,4,${day(24)},acme pricing`,
  `https://acme.example/b,2,${day(25)},acme vs rival`,
  `https://acme.example/d,1,${day(26)},acme setup`,
  `https://acme.example/a,3,${day(30)},acme pricing`,
  ...[21, 22, 23, 27, 28, 29].map(
    (n) => `https://acme.example/a,0,${day(n)},acme pricing`,
  ),
].join('\r\n')

test('bing citations: totals, pages, trend, concentration and decline', async () => {
  const r = await runReport('ai.bing-citations', { csv: CSV }, ctx)
  const d = r.data
  assert.equal(d.totalCitations, 36)
  assert.equal(d.pages, 4)
  assert.deepEqual(d.byPage[0], {
    page: 'https://acme.example/a',
    citations: 27,
    share: 0.75,
  })
  assert.equal(d.top5Share, 1)
  assert.deepEqual(d.pagesCitedOnce, {
    count: 2,
    sample: ['https://acme.example/c', 'https://acme.example/d'],
  })
  assert.deepEqual(d.trend, {
    last7: 10,
    prior7: 26,
    changePct: -61.5,
    lastDay: '2026-11-30',
  })
  assert.equal(d.byDate.length, 14)
  assert.deepEqual(d.byQuery[3], { query: 'quoted, query', citations: 1 })
  assert.equal(d.columns.citations, 'Times Cited')
  assert.deepEqual(r.findings.map((f) => f.code).sort(), [
    'citations-concentrated',
    'citations-declining',
  ])
  assert.deepEqual(d.missingDays, [])
  assert.equal(d.incomplete, false)
})

test('bing citations: sparse dates, invalid rows and missing counts cannot support decline claims', async () => {
  const sparse = CSV.split('\r\n')
    .filter((row) => !row.includes(day(27)))
    .join('\n')
  const r = await runReport('ai.bing-citations', { csv: sparse }, ctx)
  assert.equal(r.data.trend, null)
  assert.deepEqual(r.data.missingDays, [day(27)])
  assert.equal(r.data.incomplete, true)
  assert.equal(r.coverage.status, 'partial')
  assert.equal(r.data.totalCitations, 36)
  assert.ok(!r.findings.some((f) => f.code === 'citations-declining'))
  const bad = analyzeBingCitations(
    `${CSV}\nhttps://acme.example/e,n/a,2026-11-30,acme setup`,
  )
  assert.ok(bad.reasons.some((x) => x.includes('1 rows')))
  assert.equal(bad.data.trend, null)
  const rows = analyzeBingCitations(CSV.replace('Times Cited', 'Other'))
  assert.equal(rows.data.countBasis, 'rows')
  assert.equal(rows.data.trend, null)
  assert.deepEqual(rows.findings, [])
  const unknown = analyzeBingCitations(
    `${CSV}\nhttps://acme.example/e,50,unknown,acme setup`,
  )
  assert.equal(unknown.data.trend, null)
  assert.equal(unknown.data.totalCitations, 86)
  const priorGap = analyzeBingCitations(CSV.replace(day(17), '2026-10-31'))
  assert.deepEqual(priorGap.data.missingDays, [day(17)])
  assert.equal(priorGap.data.trend, null)
})

test('bing citations: pure function, file input and tolerant headers', async () => {
  const pure = analyzeBingCitations(
    'Page;Citations;Date\nhttps://acme.example/x;"1,200";12/1/2026\nhttps://acme.example/y;800;12/2/2026\n',
  )
  assert.equal(pure.data.totalCitations, 2000)
  assert.equal(pure.data.firstDay, '2026-12-01')
  assert.equal(pure.data.byQuery, null)
  assert.equal(pure.data.trend, null)
  assert.deepEqual(
    pure.findings.map((f) => f.code),
    ['citations-concentrated'],
  )
  const file = join(dir, 'bing.csv')
  await writeFile(file, CSV)
  const r = await runReport(
    'ai.bing-citations',
    { file },
    { ...ctx, allowFiles: true },
  )
  assert.equal(r.data.totalCitations, 36)
})

test('bing citations: empty export is unavailable; bad input is rejected', async () => {
  const r = await runReport(
    'ai.bing-citations',
    { csv: 'Page,Citations\n' },
    ctx,
  )
  assert.equal(r.coverage.status, 'unavailable')
  await assert.rejects(
    runReport('ai.bing-citations', { csv: 'Query,Citations\nx,1\n' }, ctx),
    /No page or URL column/,
  )
  await assert.rejects(
    runReport('ai.bing-citations', { csv: CSV, file: '/tmp/x.csv' }, ctx),
    /exactly one of file or csv/,
  )
  await assert.rejects(
    runReport('ai.bing-citations', { file: '/tmp/x.csv' }, ctx),
    (e) => e.code === 'FILES_NOT_ALLOWED',
  )
})

// ---------------------------------------------------------------- schema match
test('schema match: visible claims pass, mismatches are flagged', async () => {
  const r = await runReport(
    'site.schema-match',
    {
      urls: [
        `${base}/product`,
        `${base}/product-bad`,
        `${base}/article`,
        `${base}/future`,
      ],
    },
    ctx,
  )
  const [good, bad, article, future] = r.data.pages
  assert.equal(good.claimsChecked, 5)
  assert.equal(good.claimsVisible, 5)
  assert.equal(bad.claimsChecked, 3)
  assert.equal(bad.claimsVisible, 1)
  const byUrl = (u) =>
    r.findings
      .filter((f) => f.url === u)
      .map((f) => f.code)
      .sort()
  assert.deepEqual(byUrl(`${base}/product`), [])
  assert.deepEqual(byUrl(`${base}/product-bad`), [
    'schema-not-visible',
    'schema-price-mismatch',
  ])
  assert.deepEqual(byUrl(`${base}/article`), [
    'schema-date-mismatch',
    'schema-faq-mismatch',
    'schema-not-visible',
  ])
  assert.deepEqual(byUrl(`${base}/future`), ['schema-date-mismatch'])
  const faq = article.claims.filter((c) => c.property === 'mainEntity.name')
  assert.deepEqual(
    faq.map((c) => c.visible),
    [true, false],
  )
  assert(
    r.findings
      .find((f) => f.code === 'schema-price-mismatch')
      .observation.includes('$59.99'),
  )
  assert.equal(future.claims.length, 2)
  assert(r.coverage.reasons.some((x) => x.includes('currency symbols')))
})

test('schema match: page without JSON-LD and failed fetches are reported', async () => {
  const r = await runReport(
    'site.schema-match',
    { urls: [`${base}/plain`, `${base}/nope`] },
    ctx,
  )
  assert.equal(r.data.pages[0].claimsChecked, 0)
  assert.deepEqual(r.data.failures, [{ url: `${base}/nope`, code: 'HTTP_404' }])
  assert.equal(r.coverage.status, 'partial')
  const none = await runReport(
    'site.schema-match',
    { urls: [`${base}/nope`] },
    ctx,
  )
  assert.equal(none.coverage.status, 'unavailable')
})

test('schema match: input limits', async () => {
  await assert.rejects(
    runReport('site.schema-match', { urls: [] }, ctx),
    /INVALID_INPUT|urls/,
  )
  await assert.rejects(
    runReport(
      'site.schema-match',
      { urls: Array.from({ length: 11 }, (_, i) => `${base}/${i}`) },
      ctx,
    ),
    (e) => e.code === 'INVALID_INPUT',
  )
})

// ---------------------------------------------------------------- citation readiness
test('citation readiness: rubric scores, evidence, fixes and passages', async () => {
  const r = await runReport(
    'ai.citation-readiness',
    { urls: [`${base}/good`, `${base}/thin`] },
    ctx,
  )
  const [good, thin] = r.data.pages
  assert.equal(good.score, 100)
  assert.equal(good.fixes.length, 0)
  const answer = good.checks.find((c) => c.check === 'answer-first')
  assert(answer.evidence.includes('Acme is a pricing tool'))
  assert(
    good.checks
      .find((c) => c.check === 'named-sources')
      .evidence.includes('example.org'),
  )
  assert.equal(good.passages.length, 3)
  assert(good.passages[0].why.includes('names a source'))
  assert(good.passages.some((x) => x.why.includes('defines a term')))
  assert.equal(thin.score, 0)
  assert.deepEqual(
    thin.fixes.map((f) => f.check),
    ['answer-first', 'question-headings', 'named-sources'],
  )
  assert.deepEqual(
    r.findings.map((f) => [f.code, f.url]),
    [['citation-readiness-low', `${base}/thin`]],
  )
  assert(r.coverage.reasons.some((x) => x.includes('sum 100')))
})

test('citation readiness: unreachable pages are unavailable, not thrown', async () => {
  const r = await runReport(
    'ai.citation-readiness',
    { urls: [`${base}/nope`] },
    ctx,
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.equal(r.data.failures[0].code, 'HTTP_404')
  await assert.rejects(
    runReport('ai.citation-readiness', { urls: ['not a url'] }, ctx),
    (e) => e.code === 'INVALID_INPUT',
  )
})

// ---------------------------------------------------------------- llms coverage
test('llms coverage: sections, dead links, redirects and sitemap gaps', async () => {
  const r = await runReport('ai.llms-coverage', { url: base }, ctx)
  const d = r.data
  assert.equal(d.sitemapUrls, 7)
  assert.equal(d.sitemapUrlsLinked, 3)
  assert.equal(d.coverage, 0.4286)
  assert.equal(d.llmsLinks, 5)
  assert.equal(d.externalLinks, 1)
  assert.deepEqual(
    d.sections.map((s) => [s.section, s.sitemapUrls, s.linked]),
    [
      ['docs', 3, 0],
      ['blog', 2, 2],
      ['(root)', 1, 1],
      ['pricing', 1, 0],
    ],
  )
  assert.deepEqual(d.sectionsWithoutCoverage, ['docs', 'pricing'])
  assert.deepEqual(d.notInSitemap, [`${base}/old`, `${base}/moved`])
  assert.deepEqual(d.redirected, [
    { url: `${base}/moved`, to: `${base}/pricing` },
  ])
  const codes = r.findings.map((f) => `${f.code} ${f.url}`).sort()
  assert.deepEqual(codes, [
    `llms-dead-link ${base}/old`,
    `llms-not-in-sitemap ${base}/moved`,
    `llms-not-in-sitemap ${base}/old`,
    `llms-section-missing ${base}/docs/`,
  ])
})

test('llms coverage: no llms.txt is unavailable; input limits enforced', async () => {
  const r = await runReport('ai.llms-coverage', { url: emptyBase }, ctx)
  assert.equal(r.coverage.status, 'unavailable')
  assert.equal(r.data.llmsLinks, 0)
  await assert.rejects(
    runReport('ai.llms-coverage', { url: base, maxLinks: 101 }, ctx),
    (e) => e.code === 'INVALID_INPUT',
  )
})

// ---------------------------------------------------------------- answer compare
test('answer compare: side-by-side matrix and gaps', async () => {
  const r = await runReport(
    'ai.answer-compare',
    {
      url: `${base}/thin`,
      competitors: [`${base}/good`, `${base}/nope`],
      question: 'What is Acme pricing?',
    },
    ctx,
  )
  const d = r.data
  assert.deepEqual(
    d.pages.map((p) => p.role),
    ['you', 'competitor'],
  )
  assert.deepEqual(d.failures, [{ url: `${base}/nope`, code: 'HTTP_404' }])
  const row = (m) => d.matrix.find((x) => x.metric === m).values
  assert.equal(row('citationReadiness')[`${base}/good`], 100)
  assert.equal(row('citationReadiness')[`${base}/thin`], 0)
  assert.equal(row('freshness')[`${base}/good`], '2026-11-01')
  assert.equal(row('ageDays')[`${base}/good`], 42)
  assert.equal(row('citations')[`${base}/good`], 1)
  assert.equal(row('questionTermCoverage')[`${base}/good`], 1)
  assert.deepEqual(
    d.gaps.map((g) => g.metric),
    [
      'answerFirst',
      'questionHeadings',
      'schemaTypes',
      'freshness',
      'author',
      'citations',
      'listsOrTables',
      'citationReadiness',
    ],
  )
  assert.equal(r.findings.length, 8)
  assert(r.findings.every((f) => f.code === 'answer-gap'))
  assert.equal(r.coverage.status, 'partial')
})

test('answer compare: your page failing is unavailable; limits enforced', async () => {
  const r = await runReport(
    'ai.answer-compare',
    { url: `${base}/nope`, competitors: [`${base}/good`] },
    ctx,
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.equal(r.data.gaps.length, 0)
  await assert.rejects(
    runReport(
      'ai.answer-compare',
      {
        url: `${base}/thin`,
        competitors: [1, 2, 3, 4].map((i) => `${base}/c${i}`),
      },
      ctx,
    ),
    (e) => e.code === 'INVALID_INPUT',
  )
})

test('finding guide explains the AEO finding codes', async () => {
  for (const code of [
    'schema-not-visible',
    'schema-faq-mismatch',
    'schema-price-mismatch',
    'schema-date-mismatch',
    'llms-dead-link',
    'llms-section-missing',
    'llms-not-in-sitemap',
    'answer-gap',
    'citations-concentrated',
    'citations-declining',
    'citation-readiness-low',
  ]) {
    const r = await runReport('site.finding-guide', { code }, {})
    assert.equal(r.data.issues[0].code, code)
  }
})
