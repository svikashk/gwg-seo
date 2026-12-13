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
        env: {
          DATAFORSEO_LOGIN: 'fixture',
          DATAFORSEO_PASSWORD: 'fixture',
          AHREFS_API_KEY: 'fixture',
        },
        now: new Date('2026-12-13T04:00:00Z'),
        fetch: async (url, opts) => {
          calls.push({ url, task: opts.body ? JSON.parse(opts.body)[0] : null })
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

test('DataForSEO referring hosts with inconsistent nofollow counts retain rows but withhold ratios', async (t) => {
  const item = (name, backlinks, nofollow) => ({
    domain: `${name}.example`,
    backlinks,
    referring_links_attributes: { nofollow },
  })
  const { run } = harness(
    t,
    {
      items: [
        item('none', 4, 0),
        item('all', 4, 4),
        item('some', 3, 1),
        item('over', 4, 5),
        item('negative', 3, -1),
        item('zero', 0, 0),
        item('fraction', 2, 0.5),
        item('invalid', -1, 1),
        item('blank', 5, null),
        { ...item('disagree', 4, 3), backlinks_nofollow: 2 },
        { ...item('backup', 4, undefined), backlinks_nofollow: 1 },
        item('bad/path', 4, 1),
      ],
    },
    { items: [] },
  )
  const r = await run('referring-domains')
  assert.equal(r.data.shareBasis, 'reported-nofollow')
  assert.equal(r.data.domains.length, 11)
  const actual = Object.fromEntries(
    r.data.domains.map((x) => [x.domain.split('.')[0], x.nofollowShare]),
  )
  assert.deepEqual(actual, {
    none: 0,
    all: 1,
    some: 0.333,
    over: null,
    negative: null,
    zero: null,
    fraction: null,
    invalid: null,
    blank: null,
    disagree: null,
    backup: 0.25,
  })
  assert.equal(
    r.data.domains.find((x) => x.domain === 'invalid.example').backlinks,
    null,
  )
  assert.match(r.coverage.reasons.join(' '), /Withheld shares/)
  assert.equal((await run('referring-domains')).coverage.status, 'unavailable')
})

test('Ahrefs reports the non-dofollow complement only for valid nested integer counts', async (t) => {
  const rows = [
    [3, 2],
    [0, 0],
    [3, 4],
    [4, 0],
    [4, 4],
    [4, -1],
    [null, 1],
    [1, 0.2],
    [4, null],
  ]
  const { run, calls } = harness(
    t,
    Response.json({
      refdomains: rows.map(([links_to_target, dofollow_links], i) => ({
        domain: `host${i}.example`,
        links_to_target,
        dofollow_links,
      })),
    }),
    Response.json({ refdomains: [] }),
  )
  const params = { provider: 'ahrefs' }
  const preview = await run(
    'referring-domains',
    { ...params, dryRun: true },
    false,
  )
  assert.ok(preview.data.estimatedAhrefsUnitsMax > 0)
  await assert.rejects(run('referring-domains', params, false), {
    code: 'PAID_CONFIRMATION',
  })
  assert.equal(calls.length, 0)
  const r = await run('referring-domains', params)
  assert.equal(r.data.shareBasis, 'non-dofollow')
  assert.deepEqual(
    r.data.domains.map((x) => x.nofollowShare),
    [0.333, null, null, 1, 0, null, null, null, null],
  )
  assert.equal(
    (await run('referring-domains', params)).coverage.status,
    'unavailable',
  )
})

test('domain subsets cannot exceed their totals, and disclosed charge survives failed history', async (t) => {
  const { run } = harness(
    t,
    {
      referring_domains: 4,
      referring_main_domains: 7,
      referring_domains_nofollow: 5,
    },
    Response.json({
      status_code: 20000,
      cost: 0.003,
      tasks: [{ status_code: 40501, cost: 0.003 }],
    }),
    {
      items: [
        { anchor: 'one', backlinks: 3, referring_domains: 4 },
        { anchor: 'two', backlinks: 2, referring_domains: 2 },
      ],
    },
  )
  const r = await run('overview')
  assert.equal(r.data.summary.referringMainDomains, null)
  assert.equal(r.data.summary.nofollowReferringDomains, null)
  assert.equal(r.data.costUsd, 0.013)
  assert.equal(r.data.costComplete, true)
  assert.equal(r.data.failures.length, 1)
  const anchors = await run('anchors')
  assert.equal(
    anchors.data.anchors.find((x) => x.anchor === 'one').referringDomains,
    null,
  )
  assert.equal(anchors.data.distribution[0].share, null)
})

test('lost links confirm HEAD errors with GET and resolve internal redirects without probing external hosts', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('No external fetch')
  })
  const robots = t.mock.method(Network.prototype, 'get', async (url) => {
    assert.equal(url, 'https://store.example/robots.txt')
    return {
      url,
      status: 200,
      headers: {},
      body: 'User-agent: *\nDisallow: /private',
      bytes: 32,
      redirects: [],
    }
  })
  const calls = []
  const responses = {
    '/head404': { HEAD: [404], GET: [200] },
    '/head410': { HEAD: [410], GET: [301, '/moved'] },
    '/moved': { HEAD: [302, '/final'] },
    '/final': { HEAD: [200] },
    '/gone': { HEAD: [404], GET: [410] },
    '/blocked': { HEAD: [301, '/private'] },
    '/external': { HEAD: [302, 'https://outside.example/'] },
    '/loop': { HEAD: [301, '/loop'] },
    '/bad-chain': { HEAD: [308, '/gone'] },
  }
  t.mock.method(Network.prototype, 'hop', async (url, method) => {
    const path = new URL(url).pathname
    calls.push([path, method])
    const [status, location] = responses[path][method]
    return {
      url,
      status,
      headers: location ? { location } : {},
      body: '',
      bytes: 0,
    }
  })
  const items = [
    '/head404',
    '/head410',
    '/gone',
    '/blocked',
    '/external',
    '/loop',
    '/bad-chain',
  ].map((path) => ({
    url_from: 'https://publisher.example/story',
    url_to: `https://store.example${path}`,
    last_seen: '2026-11-12',
    dofollow: true,
  }))
  const r = await runReport(
    'links.lost',
    { target, allowPaid: true },
    {
      now: new Date('2026-12-13T00:00:00Z'),
      env: { DATAFORSEO_LOGIN: 'fixture', DATAFORSEO_PASSWORD: 'fixture' },
      fetch: async () =>
        Response.json({
          status_code: 20000,
          tasks: [{ status_code: 20000, cost: 0.01, result: [{ items }] }],
        }),
    },
  )
  const row = (path) =>
    r.data.targets.find((x) => x.target === `https://store.example${path}`)
  assert.equal(row('/head404').liveStatus, 200)
  const moved = row('/head410')
  assert.equal(moved.liveStatus, 301)
  assert.equal(moved.liveOutcome, 'redirect')
  assert.equal(moved.finalStatus, 200)
  assert.equal(moved.finalUrl, 'https://store.example/final')
  assert.equal(moved.recoveryCandidate, false)
  assert.deepEqual(
    moved.redirects.map((h) => h.status),
    [301, 302],
  )
  assert.equal(row('/blocked').probeReason, 'robots-disallowed')
  assert.equal(row('/external').probeReason, 'redirect-outside-domain')
  assert.equal(row('/loop').probeReason, 'redirect-loop')
  for (const path of ['/blocked', '/external', '/loop'])
    assert.equal(row(path).finalOutcome, 'unverified')
  assert.equal(row('/gone').liveStatus, 410)
  assert.equal(row('/bad-chain').liveStatus, 308)
  assert.equal(row('/bad-chain').finalStatus, 410)
  assert.equal(r.findings.length, 2)
  assert.ok(r.findings.every((f) => f.observation.includes('HTTP 410')))
  for (const path of ['/head404', '/head410', '/gone'])
    assert.deepEqual(
      calls.filter(([name]) => name === path).map(([, method]) => method),
      ['HEAD', 'GET'],
    )
  assert.ok(calls.every(([path]) => Object.hasOwn(responses, path)))
  assert.equal(robots.mock.callCount(), 1)
  assert.equal(network.mock.callCount(), 0)
})
