import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'

const target = 'store.example'
function harness(t, ...responses) {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected network call')
  })
  const probe = t.mock.method(Network.prototype, 'hop', async () => {
    throw Error('Unexpected probe')
  })
  t.after(() => {
    assert.equal(network.mock.callCount(), 0)
    assert.equal(probe.mock.callCount(), 0)
  })
  const calls = []
  const run = (report, params = {}, approved = true) =>
    runReport(
      `links.${report}`,
      { target, allowPaid: approved, ...params },
      {
        env: { DATAFORSEO_LOGIN: 'fixture', DATAFORSEO_PASSWORD: 'fixture' },
        now: new Date('2026-12-13T04:00:00Z'),
        fetch: async (url, opts) => {
          calls.push({ url, task: JSON.parse(opts.body)[0] })
          const next = responses.shift()
          assert.ok(next, 'unexpected provider call')
          return next instanceof Response
            ? next
            : Response.json({
                status_code: 20000,
                tasks: [{ status_code: 20000, cost: 0.01, result: [next] }],
              })
        },
      },
    )
  return { calls, run }
}

test('all four link metric previews validate inputs and never send requests', async (t) => {
  const { run, calls } = harness(t)
  for (const id of ['gap', 'anchors', 'lost', 'overview']) {
    const params = id === 'gap' ? { competitors: ['one.example'] } : {}
    const preview = await run(id, { ...params, dryRun: true }, false)
    assert.equal(preview.data.calls.length, id === 'overview' ? 2 : 1)
    await assert.rejects(run(id, params, false), { code: 'PAID_CONFIRMATION' })
    await assert.rejects(
      run(id, { ...params, dryRun: true, target: 'local' }),
      { code: 'INVALID_DOMAIN' },
    )
  }
  await assert.rejects(
    run('gap', {
      competitors: ['one.example', 'www.one.example', target],
      minCompetitors: 2,
    }),
    { code: 'INVALID_INPUT' },
  )
  for (const endDate of ['2026-02-29', '2026-12-14'])
    await assert.rejects(run('lost', { endDate, dryRun: true }), {
      code: 'INVALID_DATE',
    })
  assert.equal(calls.length, 0)
})

test('overview removes ambiguous months, excludes partial periods and reports exact evidence behind losses', async (t) => {
  const month = (date, a, b) => ({
    date,
    new_referring_domains: a,
    lost_referring_domains: b,
  })
  const { run, calls } = harness(
    t,
    { backlinks: 0, referring_domains: -1 },
    {
      items: [
        month('2026-12-01', 500, 0),
        month('2026-11-01', 4, 7),
        month('2026-10-01', 3, 6),
        month('2026-09-01', null, 90),
        month('2026-08-01', 0, 40),
        month('2026-08-15', 200, 1),
        month('2026-07-01', 3, 0),
        month('2026-06-01', 500, 1),
        month('2026-05-01', 0, 900),
        month('2026-11-31', 0, 800),
        month('2026-12-22', 1, 9),
      ],
    },
  )
  const r = await run('overview', { months: 6 })
  assert.equal(calls[1].task.date_from, '2026-06-01')
  assert.equal(r.data.summary.backlinks, 0)
  assert.equal(r.data.summary.referringDomains, null)
  assert.deepEqual(r.data.lossReview, {
    months: ['2026-07', '2026-10', '2026-11'],
    gained: 10,
    lost: 13,
  })
  assert.equal(r.data.history.length, 6)
  assert.equal(r.data.costComplete, true)
  assert.equal(r.data.costUsd, 0.02)
  assert.equal(r.findings[0].code, 'referring-domains-net-loss')
  assert.match(r.coverage.reasons.join(' '), /duplicate month/)
})

test('overview retains disclosed charges and summary without mistaking absent history for a stable month', async (t) => {
  const { run } = harness(
    t,
    { referring_domains: 6 },
    new Response(null, { status: 503 }),
    {},
    { items: [] },
  )
  const r = await run('overview')
  assert.equal(r.data.summary.referringDomains, 6)
  assert.equal(r.data.costUsd, 0.01)
  assert.equal(r.data.costComplete, false)
  assert.deepEqual(r.data.lossReview, { months: [], gained: null, lost: null })
  assert.equal(r.data.failures[0].item, 'history')
  assert.equal(r.findings.length, 0)
  assert.equal((await run('overview')).coverage.status, 'unavailable')
})

test('lost-link totals count observed flags, distinct hosts and in-scope URLs before the 20-example limit', async (t) => {
  const link = {
    url_from: 'https://www.news.example/report',
    url_to: 'https://store.example/doc#section',
    last_seen: '2026-11-01 00:00:00 +00:00',
    url_to_status_code: 404,
  }
  const rows = Array.from({ length: 21 }, (_, i) => ({
    ...link,
    url_from: `https://news.example/${i}`,
    domain_from_rank: i,
    dofollow: i % 2 === 0,
  }))
  const bad = [
    { ...link, last_seen: '2026-12-01' },
    { ...link, url_to: 'https://other.example/' },
    { ...link, url_from: 'https://a:b@news.example/' },
    { ...link, last_seen: '2026-11-31' },
  ]
  const { run, calls } = harness(
    t,
    {
      items: [
        ...rows,
        link,
        {
          ...link,
          url_from: 'https://docs.news.example/guide',
          last_seen: null,
        },
        ...bad,
      ],
    },
    { items: bad },
  )
  const p = { probeTargets: false, endDate: '2026-11-30' }
  const r = await run('lost', p)
  assert.equal(r.data.window.startDate, '2026-09-02')
  assert.equal(calls[0].task.filters[2][2], '2026-12-01 00:00:00 +00:00')
  const row = r.data.targets[0]
  assert.equal(row.target, 'https://store.example/doc')
  assert.equal(row.lostLinks, 23)
  assert.equal(row.links.length, 20)
  assert.equal(row.links[0].fromRank, 20)
  assert.equal(row.lostDofollow, 11)
  assert.equal(row.unknownFollow, 2)
  assert.equal(row.referringDomains, 2)
  assert.equal(row.liveOutcome, 'not-probed')
  assert.equal(r.findings.length, 0)
  assert.equal((await run('lost', p)).coverage.status, 'unavailable')
})

test('gap counts only distinct rival keys with positive evidence sharing the same external referrer', async (t) => {
  const a = { domain: 'buyers.example', target: 'one.example', backlinks: 4 }
  const b = { ...a, target: 'two.example', backlinks: 1 }
  const row = (first, second) => ({
    domain_intersection: { 1: first, 2: second, 3: b },
  })
  const bad = [
    row(a, { ...b, backlinks: null }),
    row(a, { ...b, backlinks: 0 }),
    row(a, { ...b, domain: 'different.example' }),
    row(a, a),
    row(a, { ...b, domain: 'blog.store.example' }),
    row(a, { ...b, domain: 'two.example' }),
    row(a, { ...b, domain: 'bad/path' }),
  ]
  const { run, calls } = harness(
    t,
    { items: [...bad, row(a, b)] },
    { items: bad },
  )
  const params = {
    competitors: ['www.one.example', 'two.example', 'one.example'],
    minCompetitors: 2,
  }
  const r = await run('gap', params)
  assert.deepEqual(calls[0].task.targets, {
    1: 'one.example',
    2: 'two.example',
  })
  assert.deepEqual(r.data.domains, [
    {
      domain: 'buyers.example',
      linksTo: ['one.example', 'two.example'],
      rank: null,
      backlinks: 5,
    },
  ])
  assert.equal(r.findings.length, 1)
  assert.equal((await run('gap', params)).coverage.status, 'unavailable')
})

test('anchors retain unknown counts without manufacturing zero or normalizing a partial denominator', async (t) => {
  const known = { anchor: 'Store', referring_domains: 5 }
  const { run } = harness(
    t,
    ...[
      ...[null, '3', -1, 1.5].map((referring_domains) => ({
        items: [known, { anchor: 'Store guides', referring_domains }],
      })),
      { items: [known, {}] },
      { items: [known, null] },
      { items: [{ anchor: null, referring_domains: 0 }] },
      { items: [] },
    ],
  )
  for (let i = 0; i < 4; i++) {
    const r = await run('anchors')
    assert.equal(r.data.anchors[1].referringDomains, null)
    assert.deepEqual(r.data.distribution, [
      { type: 'branded', referringDomains: null, share: null },
    ])
  }
  for (let i = 0; i < 3; i++)
    assert.equal((await run('anchors')).data.distribution[0].share, null)
  assert.equal((await run('anchors')).coverage.status, 'unavailable')
})
