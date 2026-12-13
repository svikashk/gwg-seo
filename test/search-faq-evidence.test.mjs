import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'
import { AiFetcher } from '../dist/reports/ai-html.js'

const site = 'https://kit.example/'
const questions = [
  'how to adjust the strap',
  'when can i return a helmet',
  'is free delivery available',
]
const html = (body) => ({ body: `<html><body>${body}</body></html>` })

async function read(t, responses, extra = {}) {
  const google = {
    accessToken: 'fixture',
    fetch: async () =>
      Response.json({
        rows: responses.flatMap((_r, i) =>
          questions.map((q) => ({
            keys: [q, site + i],
            impressions: 20,
            clicks: 1,
            ctr: 0.05,
            position: 5,
          })),
        ),
      }),
  }
  const stub = t.mock.method(AiFetcher.prototype, 'get', async (url) => ({
    response: {
      status: 200,
      headers: { 'content-type': 'text/html' },
      url,
      redirects: [],
      ...responses[Number(url.split('/').pop())],
    },
    ms: 1,
  }))
  const result = await runReport(
    'search.faq-brief',
    { site, checkPages: true, ...extra },
    { google, env: {}, now: new Date('2025-06-01T00:00:00Z') },
  )
  assert.equal(
    stub.mock.callCount(),
    extra.checkPages === false ? 0 : responses.length,
  )
  return result
}
test('FAQ checks preserve questions and withhold findings on unsuccessful, missing or redirected HTML', async (t) => {
  const responses = [
    ...[404, 429, 500, 206].map((status) => ({
      status,
      ...html('<p>Something went wrong.</p>'),
    })),
    { body: '    ' },
    html('<h2> </h2><p><script>return 1</script></p>'),
    html('<div id="app"></div>'),
    {
      ...html('<p>Welcome</p>'),
      redirects: [{ status: 301, url: site + 7, location: site }],
    },
    { ...html('<p>Welcome</p>'), headers: { 'content-type': 'text/plain' } },
    html('<p>The shop offers a 12 month warranty.</p>'),
  ]
  const r = await read(t, responses)
  assert.deepEqual(
    r.data.fetchFailures.map((x) => x.code),
    [
      'HTTP_404',
      'HTTP_429',
      'HTTP_500',
      'HTTP_206',
      'NO_TEXT',
      'NO_TEXT',
      'NO_TEXT',
      'REDIRECTED',
      'NOT_HTML',
    ],
  )
  for (const page of r.data.pages.slice(0, -1)) {
    assert.equal(page.check.checked, false)
    assert.equal(page.unanswered, null)
    assert.deepEqual(
      page.questions.map((x) => x.answered),
      [null, null, null],
    )
  }
  assert.equal(r.data.pages.at(-1).unanswered, 3)
  assert.deepEqual(
    r.findings.map((x) => [x.code, x.url]),
    [['faq-unanswered', site + 9]],
  )
  assert.equal(r.coverage.status, 'partial')
})
test('skipping checks leaves the count unknown and has no network side effects', async (t) => {
  const r = await read(t, [{}], { checkPages: false })
  assert.equal(r.data.pages[0].unanswered, null)
  assert.deepEqual(r.data.fetchFailures, [])
  assert.deepEqual(r.findings, [])
})
test('a bare question in a heading is a lexical match only, and the finding threshold counts displayed misses', async (t) => {
  const r = await read(t, [html('<h2>Is free delivery available?</h2>')])
  const page = r.data.pages[0]
  assert.equal(
    page.questions.find((q) => q.question === questions[2]).matchedIn,
    'heading',
  )
  assert.equal(page.unanswered, 2)
  assert.equal(r.findings.length, 0)
  assert.ok(r.coverage.reasons.some((x) => x.includes('answer quality')))
})
