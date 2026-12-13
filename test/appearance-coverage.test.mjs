import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

const row = (key, impressions = 100, clicks = 2) => ({
  keys: [key],
  clicks,
  impressions,
  ctr: clicks / impressions,
  position: 3,
})
const current = [row('VIDEO', 50), row('PRODUCT', 200, 1)]
const previous = [row('VIDEO'), row('PRODUCT', 300, 1)]
const url = 'https://sample.example/item'
const pages = [row(url, 50)]
async function observed(replies, options = {}) {
  let calls = 0
  const r = await runReport(
    'search.appearance',
    {
      site: 'sc-domain:sample.example',
      startDate: '2025-04-08',
      endDate: '2025-04-14',
      ...options,
    },
    {
      env: {},
      fetch: async () => {
        throw Error('Unexpected provider')
      },
      google: {
        accessToken: 'fixture',
        fetch: async () => {
          const reply = replies[calls++]
          assert.ok(reply, 'unexpected additional read')
          if (reply instanceof Error) throw reply
          return reply instanceof Response
            ? reply
            : Response.json({ rows: reply })
        },
      },
    },
  )
  assert.equal(calls, replies.length)
  assert.equal(r.data.requests, calls)
  assert.doesNotMatch(JSON.stringify(r), /private-response/)
  return r
}
const failed = (status) => new Response('private-response', { status })
test('appearance keeps matched declines and independent page reads after partial detail failures', async () => {
  for (const broken of [
    failed(503),
    failed(400),
    new TypeError('private-response'),
    [{}],
  ]) {
    const r = await observed([current, previous, broken, pages])
    assert.equal(r.coverage.status, 'partial')
    assert.deepEqual(r.data.lost, ['VIDEO'])
    assert.deepEqual(
      r.data.topPages.map((x) => x.available),
      [false, true],
    )
    assert.equal(r.data.topPages[1].pages[0].page, url)
    assert.equal(r.data.failures[0].read, 'pages for VIDEO')
  }
})
test('appearance stops after a quota rejection and keeps authorization errors explicit', async () => {
  const quota = await observed([failed(429)])
  assert.equal(quota.coverage.status, 'unavailable')
  assert.deepEqual(quota.data.skipped, ['previous'])
  assert.equal(quota.data.failures[0].code, 'HTTP 429')
  await assert.rejects(
    observed([failed(403)]),
    (e) => e.code === 'GOOGLE_API' && e.status === 403,
  )
  for (const status of [429, 403]) {
    const limited = await observed([current, previous, failed(status)])
    assert.deepEqual(limited.data.skipped, ['pages for PRODUCT'])
    assert.equal(limited.data.topPages[1].atLimit, null)
    assert.equal(limited.findings.length, 1)
  }
})
test('a missing appearance window cannot turn a previous type into a measured loss', async () => {
  const currentOnly = await observed([current, failed(503), pages, pages])
  assert.deepEqual(currentOnly.data.readAvailable, {
    current: true,
    previous: false,
  })
  assert.ok(currentOnly.data.appearances.every((a) => a.change === null))
  assert.deepEqual(currentOnly.data.lost, [])
  const previousOnly = await observed([failed(502), previous])
  assert.equal(previousOnly.coverage.status, 'partial')
  assert.deepEqual(previousOnly.data.readAvailable, {
    current: false,
    previous: true,
  })
  assert.deepEqual(previousOnly.data.lost, [])
  assert.equal(previousOnly.findings.length, 0)
})
test('appearance rejects repeated and blank keys on both levels and discloses caps independently', async () => {
  const duplicated = await observed(
    [
      current,
      [...previous, row('VIDEO'), row(' ')],
      [...pages, ...pages, row('')],
      pages,
    ],
    { pagesPerAppearance: 3 },
  )
  assert.deepEqual(duplicated.data.lost, [])
  assert.equal(duplicated.data.topPages[0].atLimit, true)
  assert.deepEqual(duplicated.data.topPages[0].pages, [])
  assert.equal(duplicated.data.topPages[1].atLimit, false)
  assert.match(duplicated.coverage.reasons.join(' '), /repeated keys/)
  const cap = await observed(
    [
      Array.from({ length: 1000 }, (_, i) => row(`TYPE${i}`)),
      [row('TYPE0')],
      pages,
    ],
    { topAppearances: 1 },
  )
  assert.deepEqual(cap.data.atLimit, { current: true, previous: false })
  assert.equal(cap.coverage.status, 'partial')
  const whole = await observed([current, previous, pages, pages])
  assert.equal(whole.coverage.status, 'complete')
  assert.equal(whole.coverage.notes.length, 2)
})
