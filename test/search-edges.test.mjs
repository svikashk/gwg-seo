import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyQuery, compareReports, runReport } from '../dist/index.js'

const site = 'https://kiln.example/'
const page = site.concat('classes/')
const dates = { startDate: '2026-11-07', endDate: '2026-11-07' }
const ctx = (get) => ({
  now: new Date('2026-12-13T08:00:00Z'),
  google: {
    accessToken: 'fixture',
    fetch: async (_, init) => {
      const q = JSON.parse(init.body)
      const rows = get(q)
      if (rows instanceof Response) return rows
      return Response.json({
        rows: rows.slice(q.startRow, q.startRow + q.rowLimit),
      })
    },
  },
})
const run = (id, get, options = {}) =>
  runReport(id, { site, ...dates, ...options }, ctx(get))
const row = (keys, clicks = 10, position = 6, impressions = 100) => ({
  keys,
  clicks,
  position,
  impressions,
  ctr: clicks / impressions,
})
const changing = 'site:kiln.example glazes'
function mix(q) {
  const prior = q.startDate !== dates.startDate
  return [
    [changing, prior ? 10 : 0],
    ['kiln', 5],
  ].map(([query, clicks]) =>
    row(
      q.dimensions.map((k) => ({ query, page, date: q.startDate })[k]),
      clicks,
    ),
  )
}
test('a click loss stays in the same audience across dates, pages, query reads and saved comparisons', async () => {
  assert.equal(classifyQuery(changing).audience, 'agent')
  assert.notEqual(
    classifyQuery(changing, { clicks: 10, impressions: 100 }).audience,
    'agent',
  )
  const human = await run('search.overview', mix, { audience: 'human' })
  const agent = await run('search.overview', mix, { audience: 'agent' })
  const all = await run('search.overview', mix)
  assert.equal(human.data.totals.change.clicks, 0)
  assert.equal(agent.data.totals.change.clicks, -10)
  assert.equal(agent.data.movers.pagesDown[0].key, page)
  assert.equal(agent.data.movers.queriesDown[0].key, changing)
  assert.equal(agent.data.audienceFilter.basis, 'query-wording-v1')
  assert.equal(agent.data.audienceFilter.byRead.length, 6)
  assert.ok(
    agent.data.audienceFilter.byRead.every(
      (b) => b.keptRows === 1 && b.excludedRows === 1,
    ),
  )
  const old = structuredClone(agent)
  delete old.data.audienceFilter.basis
  for (const other of [human, all, old])
    assert.throws(() => compareReports(agent, other), {
      code: 'SCOPE_MISMATCH',
    })
  const decay = await run('search.decay', mix, { audience: 'agent' })
  assert.equal(decay.data.rows[0].lostClicks, 10)
  const diag = await run('search.agent-queries', mix, {
    startDate: '2026-11-06',
    endDate: '2026-11-06',
  })
  assert.equal(diag.data.agentImpressionShare, 0)
  assert.deepEqual(diag.data.wordingOnly, {
    agentImpressionShare: 0.5,
    changedByClickSignals: 1,
    queries: 1,
    clicks: 10,
    impressions: 100,
    defaultThreshold: 3,
  })
})
test('capped query-augmented reads do not turn into estimated page totals or decisions', async () => {
  const r = await run('search.decay', mix, { audience: 'agent', maxRows: 1 })
  assert.equal(r.data.rows.length, 0)
  assert.equal(r.findings.length, 0)
  assert.ok(
    r.data.audienceFilter.byRead.every(
      (b) => b.incomplete && b.capped && b.keptRows === 1,
    ),
  )
  assert.match(r.coverage.reasons.join(' '), /aggregates.*withheld/)
})
test('summary retains independent daily totals and labels an incomplete query breakdown', async () => {
  for (const failed of [true, false]) {
    const r = await run(
      'reporting.summary',
      (q) => {
        if (q.dimensions[0] === 'query')
          return failed
            ? new Response('', { status: 503 })
            : [row(['one']), row(['two'])]
        return [
          row(
            [q.dimensions[0] === 'date' ? q.startDate : page],
            q.startDate === dates.startDate ? 12 : 10,
          ),
        ]
      },
      { maxRows: 2 },
    )
    assert.equal(r.data.totals.change.clicks, 2)
    assert.match(r.data.text, /queries was incomplete/)
    assert.doesNotMatch(r.data.text, /top returned query/)
  }
})
test('google.search skips blank dimension values at a page boundary without shifting offsets and rejects missing dimensions', async () => {
  const calls = []
  const go = (next) =>
    run(
      'google.search',
      (q) => {
        calls.push(q.startRow)
        return [
          ...Array.from({ length: 999 }, (_, i) => row([String(i), page])),
          row(['   ', page]),
          next,
          row(['last', page]),
        ]
      },
      { maxRows: 1003, dimensions: ['query', 'page'] },
    )
  const r = await go(row(['invalid', '']))
  assert.deepEqual(calls, [0, 1000])
  assert.equal(r.data.rows.length, 1000)
  assert.equal(r.data.excludedRows, 2)
  assert.equal(r.data.atRowLimit, false)
  assert.equal(r.data.rows.at(-1).keys[0], 'last')
  assert.match(r.coverage.reasons.join(' '), /2 Search Console rows with blank/)
  await assert.rejects(go(row(['missing'])), { code: 'GOOGLE_RESPONSE' })
})
test('native brand counts remain independent of pairs and a clipped fallback cannot claim growth', async () => {
  const native = await run('search.branded-split', (q) =>
    q.dimensions[0] === 'brandedClassification'
      ? [row(['BRANDED'], 46), row(['NON_BRANDED'], 54)]
      : [row([q.dimensions[0] === 'page' ? page : 'glazing'], 3)],
  )
  assert.equal(native.data.totalsBasis, 'native-classification')
  assert.equal(native.data.totals.nonBranded.current.clicks, 54)
  assert.equal(native.data.topNonBrandedQueries[0].clicks, 3)
  const sampled = await run(
    'search.branded-split',
    (q) =>
      q.dimensions[0] === 'brandedClassification'
        ? []
        : [
            row(['kiln', page], 30),
            row(['glazing', page], q.startDate === dates.startDate ? 3 : 50),
          ],
    { maxRows: 2, brandTerms: ['kiln'] },
  )
  assert.equal(sampled.data.totalsBasis, 'query-page-pairs')
  assert.equal(sampled.data.sampleOnly, true)
  assert.equal(sampled.data.totals.nonBranded.change, null)
  assert.equal(sampled.data.topNonBrandedQueries[0].clicksChange, null)
  assert.deepEqual(sampled.data.nonBrandedGrowthPages, [])
  assert.throws(() => compareReports(native, sampled), {
    code: 'SCOPE_MISMATCH',
  })
})
test('the longest Unicode place wins regardless of order, inferred names remain separate from listed places', async () => {
  const places = ['York', 'New York', 'São Paulo', '東京']
  for (const list of [places, [...places].reverse()]) {
    const r = await run(
      'search.local-queries',
      () =>
        [
          'class in New York',
          'lessons in York',
          'lessons in Sa\u0303o Paulo',
          '東京 陶芸',
          'near Łódź',
          'near zero waste',
          'near field communication',
          'near the end',
          'near duplicate content',
          'Yorkshire',
        ].map((q) => row([q])),
      { places: list },
    )
    assert.equal(r.data.matched, 5)
    assert.equal(r.data.inferredPlaceQueries, 1)
    assert.deepEqual(
      r.data.bySuppliedPlace.map((x) => x.key).sort(),
      [...places].sort(),
    )
    assert.equal(
      r.data.rows.find((x) => x.query === 'near Łódź').placeBasis,
      'inferred',
    )
    assert.equal(
      r.data.rows.find((x) => x.query === 'class in New York').place,
      'New York',
    )
  }
})
test('page-two does not silently treat every returned query as ranking on page two', async () => {
  const r = await run('search.page-two', (q) =>
    q.dimensions.length === 1
      ? [row([page], 11, 14, 200)]
      : [row(['good', page], 10, 2), row(['low', page], 1, 26)],
  )
  assert.equal(r.data.rows[0].queriesInPositionBand, 0)
  assert.equal(r.data.rows[0].observedQueries, 2)
  assert.match(r.findings[0].verify, /None of the returned queries/)
})
test('striking-distance selection uses unrounded boundaries with deterministic URL ties', async () => {
  const r = await run(
    'search.striking-distance',
    () => [
      row(['clay', site.concat('z')], 2, 10.5),
      row(['clay', site.concat('a')], 2, 10.5),
      row(['too high', page], 2, 10.499),
      row(['too low', page], 2, 20.001),
    ],
    { minPosition: 10.5 },
  )
  assert.deepEqual(
    r.data.rows.map((x) => x.page),
    [site.concat('a'), site.concat('z')],
  )
})
test('query drafts retain the observed input separately from the generated template', async () => {
  const query = 'pottery lessons'
  const r = await run('search.prompt-drafts', () => [row([query])])
  const draft = r.data.byIntent[0].prompts[0]
  assert.equal(draft.query, query)
  assert.equal(draft.origin, 'query-template')
  assert.notEqual(draft.prompt, query)
  assert.equal('answer' in draft, false)
})
test('brand exclusion changes lexical groups and leaves stopword-only rows visible', async () => {
  const words = [
    'zeta glaze',
    'zeta glaze class',
    'zeta pots',
    'zeta firing',
    'the and of',
  ]
  const measure = (exclude) =>
    run('search.query-clusters', () => words.map((q) => row([q])), {
      exclude,
      minQueries: 1,
    })
  const raw = await measure([])
  assert.equal(raw.data.rows[0].cluster, 'zeta')
  const clean = await measure(['zeta'])
  assert.equal(clean.data.rows.find((x) => x.cluster === 'glaze').queries, 2)
  assert.equal(
    clean.data.rows.find((x) => x.cluster === '(unclustered)').queries,
    1,
  )
})

test('saved comparisons preserve search surface and the monthly plan uses the selected audience', async () => {
  const image = await run('search.overview', mix, { searchType: 'image' })
  const web = await run('search.overview', mix)
  assert.equal(image.data.searchType, 'image')
  assert.throws(() => compareReports(image, web), { code: 'SCOPE_MISMATCH' })
  const plan = await run('reporting.month-plan', mix, { audience: 'human' })
  assert.equal(plan.data.audienceFilter.mode, 'human')
  assert.deepEqual(
    plan.data.weeks.flatMap((w) => w.actions),
    [],
  )
})
