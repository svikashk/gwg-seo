import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

function setup(t, respond) {
  const blocked = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('External network disabled')
  })
  t.after(() => assert.equal(blocked.mock.callCount(), 0))
  const calls = []
  const run = (name, input) =>
    runReport(
      `keywords.${name}`,
      { allowPaid: true, ...input },
      {
        now: new Date('2026-12-13T00:00:00Z'),
        env: { DATAFORSEO_LOGIN: 'fixture', DATAFORSEO_PASSWORD: 'fixture' },
        fetch: async (_url, options) => {
          const [task] = JSON.parse(options.body)
          calls.push(task)
          const data = respond(task, calls.length)
          if (data instanceof Response) return data
          const { cost = 0.01, status = 20000, result } = data
          return Response.json({
            status_code: 20000,
            tasks: [{ status_code: status, cost, result }],
          })
        },
      },
    )
  return { calls, run }
}
const domain = 'lake.example'
const seeds = ['ferry']
const kd = (keyword, search_volume, keyword_difficulty) => ({
  keyword,
  keyword_info: { search_volume },
  keyword_properties: { keyword_difficulty },
})
const resultItems = (...items) => ({ result: [{ items }] })
const organic = (rank_group, host = domain) => ({
  rank_group,
  url: `https://${host}/schedule`,
  type: 'organic',
})

test('gap deduplicates normalized suppliers and phrases and suppresses contradictory evidence across tasks', async (t) => {
  const { run, calls } = setup(t, ({ target1 }, n) => {
    const row = (keyword, pos, host = target1) => ({
      keyword_data: kd(keyword, 40, 20),
      first_domain_serp_element: organic(pos, host),
    })
    return {
      result: [
        {
          total_count: 90,
          items: [
            row('winter service', 5),
            row('Winter  service', 3),
            row('wrong host', 2, domain),
            row('unranked', 0),
            {
              ...row('summer', 6),
              second_domain_serp_element: n === 1 ? null : organic(9),
            },
          ],
        },
      ],
      cost: n === 1 ? 0.02 : null,
    }
  })
  const params = {
    domain,
    competitors: ['dock.example', 'www.dock.example', domain, 'port.example'],
  }
  const preview = await run('competitor-only', {
    ...params,
    dryRun: true,
    allowPaid: false,
  })
  assert.equal(preview.data.calls[0].requests, 2)
  assert.equal(calls.length, 0)
  const r = await run('competitor-only', params)
  assert.equal(r.data.keywords.length, 1)
  assert.equal(r.data.keywords[0].competitorCount, 2)
  assert.deepEqual(
    r.data.keywords[0].competitors.map((x) => x.position),
    [3, 3],
  )
  assert.equal(r.data.costComplete, false)
  assert.equal(r.data.costUsd, 0.02)
  assert.match(r.coverage.reasons.join(' '), /5 of 90/)
})

test('domain rankings retain observed zero estimates and ignore ads, invalid ranks, unsafe and unrelated URLs', async (t) => {
  const row = (serp_item) => ({
    keyword_data: kd('map', 20, 12),
    ranked_serp_element: { serp_item },
  })
  const { run } = setup(t, () =>
    resultItems(
      row({ ...organic(3, 'www.lake.example'), etv: 0 }),
      row({ ...organic(2), type: 'paid' }),
      row(organic(-1)),
      row(organic(4, 'lake.example.other')),
      row({ ...organic(2), url: 'https://u:p@lake.example/x' }),
    ),
  )
  const r = await run('domain-rankings', { domain })
  assert.equal(r.data.keywords.length, 1)
  assert.equal(r.data.keywords[0].estimatedTraffic, 0)
  assert.equal(r.coverage.status, 'partial')
  assert.ok(!JSON.stringify(r).includes('u:p'))
})

test('unknown metrics stay unscored under explicit filters while valid zero volume and defaults stay distinguishable', async (t) => {
  const { run } = setup(t, () =>
    resultItems(
      kd('none', null, 1),
      kd('zero', 0, 1),
      kd('bad', -4, 1),
      kd('guess', 20, 120),
      kd('known', 50, 20),
    ),
  )
  const ideas = await run('ideas', { seeds })
  assert.equal(
    ideas.data.keywords.find((x) => x.keyword === 'bad').searchVolume,
    null,
  )
  const r = await run('new-targets', { seeds, minVolume: 0, maxDifficulty: 20 })
  assert.deepEqual(
    r.data.opportunities.map((x) => [x.keyword, x.score]),
    [
      ['known', 40],
      ['zero', 0],
    ],
  )
  assert.equal(r.data.unknownVolume, 2)
  assert.equal(r.data.unknownDifficulty, 1)
  const free = await run('new-targets', { seeds })
  assert.equal(free.data.opportunities[1].score, 10)
  assert.equal(free.data.opportunities[1].difficultyKnown, false)
})

test('volume keeps provider variants separate, tolerates spacing and validates calendar months', async (t) => {
  const { run } = setup(t, () => ({
    result: [
      {
        keyword: ' Ferry   fare ',
        search_volume: 0,
        monthly_searches: [
          { month: 13, year: 2026 },
          { month: 6, year: 2026, search_volume: 0 },
        ],
      },
      { keyword: 'routes', search_volume: -1, competition_index: 101 },
    ],
  }))
  const r = await run('volume', { keywords: ['ferry fare', 'route'] })
  assert.deepEqual(r.data.missing, ['route'])
  assert.deepEqual(r.data.unmatched, ['routes'])
  assert.deepEqual(r.data.keywords[0].monthlySearches, [
    { year: 2026, month: 6, searchVolume: 0 },
  ])
  assert.equal(r.data.keywords[1].searchVolume, null)
  assert.equal(r.data.keywords[1].competitionIndex, null)
})

test('SERP domain examples require observed positive positions and matching queries', async (t) => {
  const { run } = setup(t, () =>
    resultItems(
      {
        domain,
        keywords_count: 2,
        keywords_positions: {
          Ferry: [0, 2, 3.1, -5, 5],
          other: [1],
          lake: [0],
        },
      },
      { domain: 'bad/path', keywords_count: 8 },
    ),
  )
  const r = await run('serp-domains', { keywords: ['ferry', 'lake'] })
  assert.equal(r.data.domains.length, 1)
  assert.deepEqual(r.data.domains[0].matchingQueries, [
    { query: 'Ferry', positions: [2, 5] },
  ])
  const limited = await run('serp-domains', { keywords: seeds, limit: 1 })
  assert.match(limited.coverage.reasons.join(' '), /limit/)
})

test('rank uses organic order with subdomain match, distinguishes no evidence and keeps known costs on interruption', async (t) => {
  const { run } = setup(t, (_, n) =>
    n === 1
      ? resultItems(
          { ...organic(4), rank_absolute: 5 },
          organic(1, 'booking.lake.example'),
        )
      : n === 2
        ? resultItems()
        : new Response(null, { status: 429 }),
  )
  const r = await run('live-rank', {
    domain,
    keywords: ['winter', 'autumn', 'spring', 'summer'],
  })
  assert.equal(r.data.keywords[0].position, 1)
  assert.equal(r.data.keywords[0].url, 'https://booking.lake.example/schedule')
  assert.equal(r.findings.length, 0)
  assert.equal(r.data.costComplete, false)
  assert.equal(r.data.costUsd, 0.02)
  assert.deepEqual(r.data.skipped, ['summer'])
})

test('AI Overview keeps unknown presence, URL evidence, invalid references and organic hosts separate', async (t) => {
  const block = (...references) => ({ type: 'ai_overview', references })
  const link = { url: 'https://port.example/berth' }
  const { run, calls } = setup(
    t,
    (_, n) =>
      [
        resultItems(),
        resultItems(block()),
        resultItems(block(link, { url: 'bad' })),
        resultItems(block({ domain })),
        resultItems(block(link), { ...organic(4, 'port.example'), domain }),
        resultItems(block(link, { url: 'https://maps.lake.example/index' })),
      ][n - 1],
  )
  const input = {
    target: domain,
    keywords: ['a', 'b', 'c', 'd', 'e', 'f map', 'F  map'],
  }
  const preview = await run('ai-overview', {
    ...input,
    dryRun: true,
    allowPaid: false,
  })
  assert.equal(preview.data.calls[0].requests, 6)
  assert.equal(calls.length, 0)
  const r = await run('ai-overview', input)
  assert.deepEqual(
    r.data.keywords.map((x) => x.cited),
    [null, null, null, null, false, true],
  )
  assert.equal(r.data.keywords[0].aiOverview, null)
  assert.equal(r.data.keywords[4].organicPosition, null)
  assert.equal(r.findings.length, 1)
  assert.deepEqual(r.data.summary, { checked: 5, withAiOverview: 5, cited: 1 })
})

test('empty samples preserve disclosed costs without presenting empty rankings or volume as measured zeros', async (t) => {
  const { run } = setup(t, () => ({ result: [] }))
  for (const [name, input] of [
    ['ideas', { seeds }],
    ['volume', { keywords: seeds }],
    ['domain-rankings', { domain }],
    ['new-targets', { seeds }],
    ['serp-domains', { keywords: seeds }],
  ]) {
    const r = await run(name, input)
    assert.equal(r.coverage.status, 'unavailable', name)
    assert.equal(r.data.costUsd, 0.01, name)
  }
})

test('reported task failures count once, unknown interrupted requests preserve known charges and skip remaining terms', async (t) => {
  const { run } = setup(
    t,
    (_, n) =>
      [
        resultItems(organic(2)),
        Response.json({
          status_code: 20000,
          cost: 0.003,
          tasks: [
            { status_code: 40501, cost: 0.003, status_message: 'do-not-echo' },
          ],
        }),
        Response.json({
          status_code: 20000,
          cost: 0.004,
          tasks: [{ status_code: 40501 }],
        }),
        new Response(null, { status: 429 }),
      ][n - 1],
  )
  const r = await run('live-rank', {
    domain,
    keywords: ['one', 'two', 'three', 'four', 'five'],
  })
  assert.equal(r.data.costUsd, 0.017)
  assert.equal(r.data.costComplete, false)
  assert.deepEqual(
    r.data.failures.map((f) => f.costUsd),
    [0.003, 0.004, undefined],
  )
  assert.deepEqual(r.data.skipped, ['five'])
  assert.ok(!JSON.stringify(r).includes('do-not-echo'))
  assert.match(r.coverage.reasons.join(' '), /missing charges/)
})

test('a rejected task with disclosed zero differs from an undisclosed or malformed cost', async (t) => {
  const { run } = setup(t, (_, n) => ({
    status: 40501,
    cost: [0, null, -1][n - 1],
  }))
  for (const cost of [0, null, null]) {
    const r = await run('ai-overview', { target: domain, keywords: ['sail'] })
    assert.equal(r.data.costUsd, cost)
    assert.equal(r.data.costComplete, cost === 0)
    assert.equal(r.coverage.status, 'unavailable')
  }
})

test('malformed paid SERP stops the batch without losing the task charge', async (t) => {
  const { run } = setup(t, (_, n) =>
    n === 1 ? resultItems(organic(2)) : resultItems(organic(-1)),
  )
  const r = await run('live-rank', {
    domain,
    keywords: ['one', 'two', 'three'],
  })
  assert.equal(r.data.costUsd, 0.02)
  assert.equal(r.data.costComplete, true)
  assert.deepEqual(r.data.failures, [
    { keyword: 'two', code: 'DATAFORSEO_RESPONSE', costUsd: 0.01 },
  ])
  assert.deepEqual(r.data.skipped, ['three'])
})

test('fatal account error before any usable rows retains the known batch total with redacted detail', async (t) => {
  const { run } = setup(t, (_, n) =>
    n === 1
      ? { status: 40501, cost: 0.003 }
      : Response.json({
          status_code: 40200,
          cost: 0.004,
          status_message: 'hidden',
        }),
  )
  await assert.rejects(
    run('live-rank', { domain, keywords: ['a', 'b', 'c'] }),
    (err) =>
      err.code === 'DATAFORSEO_API' &&
      err.message.includes('$0.007') &&
      !err.message.includes('hidden'),
  )
})
