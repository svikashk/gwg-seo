import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareReports, runReport } from '../dist/index.js'

const eventName = 'Booking_Done'
const input = {
  property: '123456',
  startDate: '2026-11-01',
  endDate: '2026-11-28',
}
const row = (dims, metrics) => ({
  dimensionValues: dims.map((value) => ({ value })),
  metricValues: metrics.map((n) => ({ value: String(n) })),
})
function fixture(alter = () => {}, now = '2026-12-13T08:00:00Z') {
  const requests = []
  return {
    requests,
    ctx: {
      now: new Date(now),
      google: {
        accessToken: 'test',
        fetch: async (_, init) => {
          const q = JSON.parse(init.body)
          requests.push(q)
          const before = q.dateRanges[0].startDate !== input.startDate
          const event = q.metrics[0].name === 'eventCount'
          const observed = before
            ? [row(['/guide', 'claude.ai', 'Referral'], [2, 2])]
            : [
                row(
                  ['/pricing?lead=hidden', 'chatgpt.com', 'AI Assistant'],
                  [3, 2],
                ),
                row(['/pricing#start', 'chatgpt.com', 'Referral'], [1, 1]),
                row(['/accounts/hidden', 'claude.ai', 'Referral'], [2, 1]),
                row(['/guide', 'unknown.example', 'AI Assistant'], [1, 0]),
              ]
          const rows = event
            ? observed
            : [
                row(
                  q.dimensions.length === 1
                    ? ['chatgpt.com']
                    : ['chatgpt.com', '/pricing'],
                  before ? [5, 3, 1] : [10, 6, 8],
                ),
              ]
          const res = alter({ event, before, rows, q }) ?? {
            rowCount: rows.length,
            rows,
          }
          return res instanceof Response ? res : Response.json(res)
        },
      },
    },
  }
}
const report = (f, args = { eventName }) =>
  runReport('search.ai-referrals', { ...input, ...args }, f.ctx)
test('no event is silently selected or requested. An exact name adds only two bounded reads and stays separate from sessions', async () => {
  const f = fixture()
  const traffic = await report(f, {})
  assert.equal(f.requests.length, 4)
  assert.match(traffic.data.conversionQuestion, /Which completed action/)
  assert.equal(traffic.data.selectedEvent, null)
  const r = await report(f)
  assert.equal(f.requests.length, 10)
  for (const q of f.requests.slice(-2)) {
    assert.equal(q.limit, 500)
    const [choice, source] = q.dimensionFilter.andGroup.expressions
    assert.deepEqual(choice.filter, {
      fieldName: 'eventName',
      stringFilter: {
        matchType: 'EXACT',
        value: eventName,
        caseSensitive: true,
      },
    })
    const [channel, referral] = source.orGroup.expressions
    assert.equal(channel.filter.stringFilter.value, 'AI Assistant')
    assert.equal(
      referral.andGroup.expressions[0].filter.stringFilter.value,
      'Referral',
    )
    const regex = new RegExp(
      referral.andGroup.expressions[1].filter.stringFilter.value,
      'i',
    )
    assert.equal(regex.test('app.ChatGPT.com'), true)
    assert.equal(regex.test('chatgpt.com.example'), false)
  }
  const d = r.data
  assert.equal(d.selectedEvent.current.total, 7)
  assert.equal(d.selectedEvent.previous.total, 2)
  assert.equal(d.selectedEvent.change, 5)
  assert.equal(d.totals.current.keyEvents, 8)
  assert.equal(d.totals.current.sessions, 10)
  assert.equal(d.selectedEvent.current.unassignedCount, 2)
  assert.deepEqual(
    d.selectedEvent.current.byAssistant.map((a) => [
      a.assistant,
      a.channelCount,
      a.referralCount,
    ]),
    [
      ['ChatGPT', 3, 1],
      ['Claude', 0, 2],
      ['Unrecognized source', 1, 0],
    ],
  )
  assert.equal(d.selectedEvent.current.landingPages[0].landingPage, '/pricing')
  assert.equal(d.selectedEvent.current.landingPages[0].count, 4)
  assert.ok(!JSON.stringify(r).includes('hidden'))
  assert.throws(() => compareReports(r, traffic), { code: 'SCOPE_MISMATCH' })
  await assert.rejects(report(f, { eventName: 'cost@per' }), {
    code: 'INVALID_INPUT',
  })
  assert.equal(f.requests.length, 10)
})
test('paid tags, deceptive hosts, first-party organic and unknown source traffic never become named assistant events', async () => {
  const f = fixture(({ rows, event, before }) => {
    if (event && !before)
      for (const [source, channel] of [
        ['chatgpt.com', 'Paid Search'],
        ['claude.ai', 'Organic Search'],
        ['fakeclaude.ai', 'Referral'],
        ['perplexity.ai', 'Unassigned'],
      ])
        rows.push(row(['/buy', source, channel], [20, 12]))
  })
  const r = await report(f)
  assert.equal(r.data.selectedEvent.current.total, 7)
  assert.equal(r.data.selectedEvent.change, null)
  const a = await runReport(
    'analytics.conversions',
    { ...input, eventName },
    f.ctx,
  )
  assert.deepEqual(a.data.byAssistant, r.data.selectedEvent.current.byAssistant)
  assert.equal(a.data.totals.count, 87)
  const privateSummary = await runReport(
    'analytics.conversions',
    { ...input, eventName, summaryOnly: true },
    f.ctx,
  )
  assert.equal(privateSummary.data.byAssistant, undefined)
  assert.ok(!JSON.stringify(privateSummary.data).includes('ChatGPT'))
})
test('a failed or thresholded previous event read preserves independent current values and suppresses event deltas', async () => {
  for (const previous of [
    new Response('', { status: 503 }),
    { rows: [], rowCount: 0 },
    { rows: [row(['/', 'claude.ai', 'Referral'], [1, 1])], rowCount: 2 },
    {
      rows: [row(['/', 'claude.ai', 'Referral'], [1, 1])],
      rowCount: 1,
      metadata: { subjectToThresholding: true },
    },
  ]) {
    const f = fixture(({ event, before }) =>
      event && before ? previous : undefined,
    )
    const r = await report(f)
    assert.equal(r.coverage.status, 'partial')
    assert.equal(r.data.selectedEvent.change, null)
    assert.equal(r.data.selectedEvent.current.total, 7)
    assert.ok(r.data.selectedEvent.previous.gaps.length)
    assert.equal(r.data.byAssistant[0].sessionsChange, 5)
  }
})
test('recent windows mark property processing uncertainty around UTC midnight, preserving explicit zeros separately from absent rows', async () => {
  const f = fixture(({ event, before }) =>
    event && before
      ? { rowCount: 1, rows: [row(['/', 'claude.ai', 'Referral'], [0, 0])] }
      : undefined,
  )
  const measured = await report(f)
  assert.equal(measured.data.selectedEvent.previous.total, 0)
  assert.equal(measured.data.selectedEvent.change, 7)
  for (const now of ['2026-11-30T00:01:00Z', '2026-11-30T23:59:59Z']) {
    const r = await report(fixture(undefined, now), { eventName: 'page_view' })
    assert.equal(r.data.preliminary, true)
    assert.match(r.data.selectedEvent.triggerCheck, /browsing/)
    assert.equal(r.data.selectedEvent.change, null)
  }
})

test('event exports lead with occurrences and retain unknown periods, session-only output stays compatible', async () => {
  const { renderReport } = await import('../dist/render.js')
  const f = fixture(({ event, before }) =>
    event && before ? { rowCount: 0, rows: [] } : undefined,
  )
  const r = await report(f)
  const csv = renderReport(r, 'csv')
  assert.match(
    csv,
    /eventName,period,assistant,occurrences,channelCount,referralCount,coverage,startDate,endDate/,
  )
  assert.match(
    csv,
    /Booking_Done,current,ChatGPT,4,3,1,observed,2026-11-01,2026-11-28/,
  )
  assert.match(csv, /Booking_Done,previous,,,,,unavailable/)
  assert.match(
    renderReport(r, 'markdown'),
    /Selected event occurrences .*current 7 .*previous Unknown .*change Unknown/,
  )
  assert.match(renderReport(r, 'html'), /Selected event occurrences/)
  assert.match(
    renderReport(r, 'evidence-csv'),
    /selectedEvent\/current\/byAssistant/,
  )
  const traffic = await report(f, {})
  assert.match(renderReport(traffic, 'csv'), /^assistant,sessions/)
  assert.match(renderReport(traffic, 'markdown'), /Which completed action/)
})
