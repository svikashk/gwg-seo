import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import {
  analytics,
  coverageGaps,
  renderReport,
  report,
  runReport,
  searchAnalytics,
  searchConsole,
  searchOpportunities,
} from '../dist/index.js'

test('scope notes do not hide errors or change the legacy reasons array', () => {
  const note = 'Method <mark>'
  const gap = 'Unrecognized <gap>'
  const r = report('example', {}, [gap, gap], [], [note, note, gap])
  assert.equal(r.coverage.status, 'partial')
  assert.deepEqual(r.coverage.reasons, [gap, note])
  assert.deepEqual(r.coverage.notes, [note])
  assert.deepEqual(coverageGaps(r.coverage), [gap])
  assert.deepEqual(coverageGaps({ status: 'partial', reasons: [note] }), [note])
  for (const format of ['html', 'markdown']) {
    const out = renderReport(r, format)
    assert.match(
      out,
      /Coverage limits.*Unrecognized &lt;gap&gt;.*Method notes.*Method &lt;mark&gt;/s,
    )
    assert.doesNotMatch(out.split('`'.repeat(6))[0], /<mark>/)
    if (format === 'markdown')
      assert.deepEqual(
        JSON.parse(out.split('`'.repeat(6))[1].slice(4)).coverage,
        r.coverage,
      )
  }
  assert.deepEqual(JSON.parse(renderReport(r)).coverage, r.coverage)
})
const dates = { startDate: '2026-05-01', endDate: '2026-05-07' }
const opts = { site: 'sc-domain:example.com', ...dates }
const google = (body) => ({
  accessToken: 'fixture',
  fetch: async () => Response.json(body),
})
test('a final GSC page below the cap carries method notes through opportunity ranking', async () => {
  const ctx = google({
    rows: [
      {
        keys: ['term', 'https://example.com/'],
        clicks: 2,
        impressions: 200,
        ctr: 0.01,
        position: 5,
      },
    ],
  })
  const r = await searchConsole(opts, ctx)
  assert.equal(r.coverage.status, 'complete')
  assert.equal(r.coverage.notes.length, 2)
  assert.deepEqual(coverageGaps(r.coverage), [])
  const ideas = searchOpportunities(r)
  assert.equal(ideas.coverage.status, 'complete')
  assert.match(ideas.coverage.notes.join(' '), /anonymized.*heuristic/)
  for (const change of [{ maxRows: 1 }, { dataState: 'all' }]) {
    const limited = searchOpportunities(
      await searchConsole({ ...opts, ...change }, ctx),
    )
    assert.equal(limited.coverage.status, 'partial')
    assert.equal(coverageGaps(limited.coverage).length, 1)
  }
})
test('oversized filters fail before sending a broader or different request', async () => {
  const filter = { dimension: 'page', operator: 'contains', expression: 'abc' }
  let calls = 0
  for (const filters of [
    Array(11).fill(filter),
    [{ ...filter, expression: 'a'.repeat(4097) }],
  ]) {
    for (const request of [searchConsole, searchAnalytics])
      await assert.rejects(
        request(
          { ...opts, dimensions: ['page'], filters },
          {
            accessToken: 'fixture',
            fetch: async () => {
              calls++
              return Response.json({})
            },
          },
        ),
        { code: 'INVALID_FILTERS' },
      )
  }
  assert.equal(calls, 0)
})
test('analytics keeps scope separate from missing totals, sampling and suppression', async () => {
  const body = {
    rowCount: 1,
    rows: [
      {
        dimensionValues: [{ value: '/a' }],
        metricValues: ['3', '2', '0'].map((value) => ({ value })),
      },
    ],
  }
  const request = { ...dates, property: '123456' }
  const r = await analytics(request, google(body))
  assert.equal(r.coverage.status, 'complete')
  assert.match(r.coverage.notes[0], /Organic Search/)
  for (const change of [
    { rowCount: undefined },
    { rowCount: 2 },
    { metadata: { subjectToThresholding: true } },
    { metadata: { samplingMetadatas: [{}] } },
    { metadata: { dataLossFromOtherRow: true } },
  ]) {
    const limited = await analytics(request, google({ ...body, ...change }))
    assert.equal(limited.coverage.status, 'partial')
    assert.equal(coverageGaps(limited.coverage).length, 1)
  }
})
test('orphan review needs every sitemap address and a complete link graph, even with enough fetched pages', async (t) => {
  let url
  let status = 200
  let declarations = 1
  const server = createServer((req, res) => {
    if (req.url === '/robots.txt')
      return res.end(
        'User-agent: *\nAllow: /\n' +
          ('Sitemap: ' + url + '/sitemap.xml\n').repeat(declarations),
      )
    if (req.url === '/sitemap.xml')
      return res.end(
        '<urlset>' +
          ['/', '/alone', '/removed']
            .map((path) => '<url><loc>' + url + path + '</loc></url>')
            .join('') +
          '</urlset>',
      )
    res.writeHead(
      req.url === '/removed' ? 410 : req.url === '/extra' ? status : 200,
      { 'Content-Type': 'text/html' },
    )
    res.end(req.url === '/' ? '<a href="/extra">Other</a>' : '<p>Example</p>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  url = 'http://127.0.0.1:' + server.address().port
  const ctx = { network: { allowPrivate: true } }
  for (const id of [
    'site.robots',
    'site.bot-access',
    'site.sitemap',
    'site.finding-guide',
    'site.url-batch',
  ]) {
    const r = await runReport(
      id,
      id === 'site.finding-guide'
        ? {}
        : id === 'site.url-batch'
          ? { urls: [url] }
          : { url: id === 'site.sitemap' ? url + '/sitemap.xml' : url },
      ctx,
    )
    assert.equal(r.coverage.status, 'complete', id)
    assert.ok(r.coverage.notes.length)
  }
  const full = await runReport('site.internal-links', { url }, ctx)
  assert.equal(full.coverage.status, 'complete')
  assert.equal(full.data.orphansConfirmed, true)
  assert.deepEqual(
    full.findings.filter((f) => f.code === 'orphan-page').map((f) => f.url),
    [url + '/alone'],
  )
  status = 503
  const failed = await runReport('site.internal-links', { url }, ctx)
  assert.equal(failed.coverage.status, 'partial')
  assert.equal(failed.data.orphansConfirmed, false)
  assert.ok(!failed.findings.some((f) => f.code === 'orphan-page'))
  assert.deepEqual(failed.data.orphans, [url + '/alone'])
  const limited = await runReport(
    'site.sitemap',
    { url: url + '/sitemap.xml', maxUrls: 1 },
    ctx,
  )
  assert.equal(limited.coverage.status, 'partial')
  assert.match(coverageGaps(limited.coverage).join(' '), /Retained/)
  declarations = 51
  for (const id of ['site.robots', 'site.bot-access']) {
    const r = await runReport(id, { url }, ctx)
    assert.equal(r.coverage.status, 'partial')
    assert.equal(r.data.sitemaps.length, 50)
  }
})

test('a successful HTML error page, corrupted policy or invalid robots file cannot imply permission', async (t) => {
  let body = '',
    type = 'text/plain',
    pages = 0
  const server = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.setHeader('content-type', type)
      return res.end(body)
    }
    pages++
    res.setHeader('content-type', 'text/html')
    res.end('<h1>Public</h1>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port
  const ctx = { network: { allowPrivate: true } }
  for (const [content, mime] of [
    ['<html>Login</html>', 'text/html'],
    ['<html>Login</html>', 'text/plain'],
    ['No service', 'text/plain'],
    ['User-agent: *\nDisallow: /\ufffd', 'text/plain'],
    ['User-agent: *\nAllow: /' + 'x'.repeat(2050), 'text/plain'],
    ['{}', 'application/json'],
  ]) {
    body = content
    type = mime
    for (const id of ['site.robots', 'site.bot-access', 'page.audit']) {
      await assert.rejects(runReport(id, { url }, ctx), {
        code: 'ROBOTS_UNAVAILABLE',
      })
    }
  }
  assert.equal(pages, 0)
  type = 'text/plain'
  for (const s of ['', '# Empty', 'Sitemap: https://example.com/sitemap.xml']) {
    body = s
    assert.equal(
      (await runReport('site.robots', { url }, ctx)).data.allowed,
      true,
    )
  }
  body = 'User-agent: *\r\nDisallow: /'
  assert.equal(
    (await runReport('site.robots', { url }, ctx)).data.allowed,
    false,
  )
})
