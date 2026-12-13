import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CrawlSession } from '../dist/crawl.js'
import { runReport } from '../dist/index.js'

// Inject a bounded HTML response and exercise the real text and link readers.
function fixture(t) {
  const cases = new Map()
  t.mock.method(CrawlSession.prototype, 'html', async (url) => {
    const row = cases.get(url)
    if (!row) throw Error('unexpected page')
    const body =
      '<html><head><title>Report</title></head><body>' +
      (row.html ?? row.text) +
      '</body></html>'
    return {
      url,
      status: 200,
      body,
      headers: { 'content-type': 'text/html' },
      redirects: [],
      bytes: body.length,
    }
  })
  return async (brand, ...rows) => {
    const urls = rows.map((r, i) => {
      const url = `https://publisher.example/${i}`
      cases.set(url, typeof r === 'string' ? { text: r } : r)
      return url
    })
    return runReport(
      'links.unlinked-mentions',
      { brand, target: 'company.example', urls },
      {
        env: {},
        fetch: async () => {
          throw Error('no provider')
        },
      },
    )
  }
}
test('short names use complete literal matches and skip embedded hits when choosing the excerpt', async (t) => {
  const check = fixture(t)
  const r = await check(
    'AI',
    'Paid tools',
    'studio.ai',
    'AI.tools',
    'AI2',
    '_AI',
    'main',
    'πAI',
    'AIs',
    'Paid tools include AI.',
    `paid ${'x'.repeat(120)} The “Ai” service.`,
  )
  assert.deepEqual(
    r.data.checked.slice(0, 8).map((x) => [x.state, x.excerpt]),
    Array.from({ length: 8 }, () => ['brand-not-seen', null]),
  )
  assert.deepEqual(r.data.candidates, [
    'https://publisher.example/8',
    'https://publisher.example/9',
  ])
  assert.match(r.data.checked.at(-1).excerpt, /“Ai”/)
  assert.doesNotMatch(r.data.checked.at(-1).excerpt, /paid/)
  assert.equal(r.findings.length, 2)
})
test('punctuation is literal inside brand names, including regular-expression characters', async (t) => {
  const check = fixture(t)
  for (const [brand, positive, negative] of [
    ['C++', 'Try (C++).', 'C+++ and C++17'],
    ['C#', 'Use C# today.', 'ABC#'],
    ['.NET', 'Try .NET!', 'studio.net and xNET'],
    ['AT&T', 'AT&T’s offer', 'CAT&T'],
    ['A.B', 'An A.B video', 'AxB'],
    ['[Lab]', 'About [Lab]', 'Lab'],
    ['Build (Pro)', 'Build (Pro)!', 'Build Pro'],
    ['A+B', 'A+B!', 'AAAB'],
    ["O'Reilly", "O'Reilly books", "AnO'Reilly variant"],
  ]) {
    const r = await check(brand, positive, negative)
    assert.deepEqual(
      r.data.checked.map((x) => x.state),
      ['candidate', 'brand-not-seen'],
      brand,
    )
  }
})
test('Unicode letters, marks, joiners and whitespace keep multilingual evidence intact', async (t) => {
  const check = fixture(t)
  for (const [brand, positive, negative] of [
    ['Café', 'A CAFE\u0301 review', 'CAFÉTERIA'],
    ['ДОМ', '«Дом»', 'дома'],
    ['東京', '「東京」', '東京都'],
    ['نور', '«نور»', 'النور'],
    ['नम', '(नम)', 'नमा'],
    ['AB', 'Use ab.', 'AB\u200Ccompany'],
    ['Bücher Shop', 'BÜCHER\u00a0  Shop', 'Bücher Shops'],
  ]) {
    const r = await check(brand, positive, negative)
    assert.deepEqual(
      r.data.checked.map((x) => x.state),
      ['candidate', 'brand-not-seen'],
      brand,
    )
    assert.equal(
      r.data.checked[0].excerpt,
      positive.normalize('NFC').replace(/\s+/gu, ' '),
    )
  }
})
test('an explicit nofollow link or truncated body still precludes a recommendation', async (t) => {
  const check = fixture(t)
  const r = await check(
    'AI',
    {
      html: '<p>AI.</p><a href="https://company.example/" rel="nofollow">read more</a>',
    },
    { text: `AI. ${'x'.repeat(200000)}` },
  )
  assert.deepEqual(
    r.data.checked.map((x) => x.state),
    ['linked', 'unknown'],
  )
  assert.deepEqual(r.data.candidates, [])
})

test('adjacent headings stay separate, inline formatting stays joined, hidden text is ignored', async (t) => {
  const check = fixture(t)
  const r = await check(
    'AI',
    { html: '<h1>AI</h1><h2>Weather</h2>' },
    { html: '<p>p<em>ai</em>d</p>' },
    { html: '<script>AI.</script><p hidden>AI.</p><p>Guide</p>' },
    { html: '<p>A</p><p>I</p>' },
  )
  assert.deepEqual(
    r.data.checked.map((row) => row.state),
    ['candidate', 'brand-not-seen', 'brand-not-seen', 'brand-not-seen'],
  )
})
