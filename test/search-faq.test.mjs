import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import {
  buildFaqBrief,
  checkAnswer,
  listReports,
  runReport,
  suggestFaqQuestion,
} from '../dist/index.js'

let server, base
const network = { network: { allowPrivate: true } }
const NOW = new Date('2026-12-07T00:00:00Z')

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path === '/guide') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(
        `<!doctype html><html lang="en"><head><title>Budget guide</title></head><body><main><h1>Budget guide</h1><h2>What is a budget calculator?</h2><p>A tool that adds up income and costs.</p><h3>Your data</h3><p>You can export every budget to CSV.</p></main></body></html>`,
      )
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

// query, page path, clicks, impressions, position
const SEED = [
  ['what is a budget calculator', '/guide', 2, 120, 5],
  ['what is budget calculator', '/guide', 1, 40, 6],
  ['how to use a budget calculator for rent', '/guide', 0, 80, 9],
  [
    'list the best budget calculators for freelancers 2026',
    '/guide',
    0,
    60,
    12,
  ],
  ['does acme budget calculator work offline', '/guide', 0, 30, 8],
  ['can i export my budget', '/guide', 0, 25, 7],
  ['budget calculator', '/guide', 50, 900, 2],
  ['is acme free', '/pricing', 0, 10, 3],
  ['acme pricing', '/pricing', 10, 200, 1],
]
const google = (seed = SEED) => ({
  accessToken: 't',
  fetch: async (url, init) => {
    assert.match(String(url), /searchAnalytics\/query$/)
    const body = JSON.parse(init.body)
    assert.deepEqual(body.dimensions, ['query', 'page'])
    const rows = body.startRow
      ? []
      : seed.map(([q, p, clicks, impressions, position]) => ({
          keys: [q, `${base}${p}`],
          clicks,
          impressions,
          ctr: impressions ? clicks / impressions : 0,
          position,
        }))
    return new Response(JSON.stringify({ rows }), { status: 200 })
  },
})

test('faq brief is registered with a Search Console requirement', () => {
  const r = listReports().find((x) => x.id === 'search.faq-brief')
  assert.ok(r)
  assert.equal(r.category, 'search')
  assert.deepEqual(r.requires, ['google-search-console'])
})

test('faq brief groups question queries per page and checks the page text', async () => {
  const r = await runReport(
    'search.faq-brief',
    { site: 'sc-domain:ex.com', checkPages: true },
    { ...network, google: google(), now: NOW },
  )
  assert.equal(r.data.startDate, '2026-11-07')
  assert.equal(r.data.pages.length, 2)
  const guide = r.data.pages[0]
  assert.equal(guide.page, `${base}/guide`)
  assert.equal(guide.impressions, 1255)
  assert.equal(guide.questionImpressions, 355)
  assert.deepEqual(guide.check, { checked: true, faqSchema: false })
  assert.deepEqual(
    guide.questions.map((q) => [q.question, q.impressions, q.answered]),
    [
      ['what is a budget calculator', 160, true],
      ['how to use a budget calculator for rent', 80, false],
      ['list the best budget calculators for freelancers 2026', 60, false],
      ['does acme budget calculator work offline', 30, false],
      ['can i export my budget', 25, true],
    ],
  )
  assert.deepEqual(guide.questions[0].variants, ['what is budget calculator'])
  assert.equal(guide.questions[0].matchedIn, 'heading')
  assert.equal(guide.questions[4].matchedIn, 'paragraph')
  assert.ok(guide.questions[2].kinds.includes('agent'))
  assert.equal(
    guide.questions[2].suggested,
    'What are the best budget calculators for freelancers 2026?',
  )
  assert.equal(
    guide.questions[1].suggested,
    'How do you use a budget calculator for rent?',
  )
  assert.equal(guide.unanswered, 3)
  assert.ok(!guide.questions.some((q) => q.question === 'budget calculator'))
  const pricing = r.data.pages[1]
  assert.equal(pricing.questions[0].answered, null)
  assert.equal(pricing.check.checked, false)
  assert.equal(r.data.fetchFailures.length, 1)
  const f = r.findings.filter((x) => x.code === 'faq-unanswered')
  assert.equal(f.length, 1)
  assert.equal(f[0].url, `${base}/guide`)
  assert.match(f[0].observation, /^3 questions with 20\+ impressions/)
  assert.ok(f[0].verify)
  assert.equal(r.coverage.status, 'partial')
  assert.ok(!JSON.stringify(r).includes(String.fromCharCode(0x2014)))
})

test('faq brief without page checks, and with no Search Console rows', async () => {
  const r = await runReport(
    'search.faq-brief',
    { site: 'sc-domain:ex.com', pages: 1, questionsPerPage: 2 },
    { google: google(), now: NOW },
  )
  assert.equal(r.data.pages.length, 1)
  assert.equal(r.data.pages[0].questions.length, 2)
  assert.equal(r.data.pages[0].questions[0].answered, null)
  assert.equal(r.findings.length, 0)
  assert.ok(r.coverage.reasons.some((x) => /checkPages/.test(x)))

  const empty = await runReport(
    'search.faq-brief',
    { site: 'sc-domain:ex.com', checkPages: true },
    { ...network, google: google([]), now: NOW },
  )
  assert.equal(empty.coverage.status, 'unavailable')
  assert.deepEqual(empty.data.pages, [])

  const none = await runReport(
    'search.faq-brief',
    { site: 'sc-domain:ex.com' },
    {
      google: google([['budget calculator', '/guide', 5, 100, 3]]),
      now: NOW,
    },
  )
  assert.equal(none.data.pages.length, 0)
  assert.ok(none.coverage.reasons.some((x) => /No question-shaped/.test(x)))
})

test('faq brief validates input', async () => {
  const ctx = { google: google(), now: NOW }
  for (const bad of [
    { pages: 0 },
    { pages: 51 },
    { overlap: 2 },
    { checkPages: 'yes' },
    { extra: 1 },
  ])
    await assert.rejects(
      runReport('search.faq-brief', { site: 'sc-domain:ex.com', ...bad }, ctx),
    )
})

test('faq helpers: wording, de-duplication, malformed rows, answer check', () => {
  assert.equal(
    suggestFaqQuestion('can you compare acme, rival and other tools?'),
    'How do acme, rival and other tools compare?',
  )
  assert.equal(
    suggestFaqQuestion('acme vs rival'),
    'What is the difference between acme and rival?',
  )
  assert.equal(
    suggestFaqQuestion('site:ex.com explain zero based budgeting'),
    'What is zero based budgeting?',
  )
  const brief = buildFaqBrief([
    {
      query: 'what is zero based budgeting',
      page: '',
      clicks: 0,
      impressions: 99,
      position: 3,
    },
    {
      query: 'what is zero based budgeting',
      page: 'https://ex.com/a',
      clicks: 0,
      impressions: 4,
      position: 3,
    },
  ])
  assert.equal(brief.pages.length, 0)
  const check = checkAnswer(['zero', 'bas', 'budget'], {
    headings: ['Budget basics'],
    paragraphs: [],
  })
  assert.equal(check.answered, false)
  assert.deepEqual(check.missingTokens, ['zero', 'bas'])
})
