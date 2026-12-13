import assert from 'node:assert/strict'
import test from 'node:test'
import { coverageGaps } from '../dist/model.js'
import { runReport } from '../dist/registry.js'
import {
  analyzeHourly,
  brandTermsRegex,
} from '../dist/reports/search-gsc-analysis.js'

const window = {
  site: 'sc-domain:example.com',
  startDate: '2026-11-16',
  endDate: '2026-11-22',
}
const row = (key, clicks = 10) => ({
  keys: Array.isArray(key) ? key : [key],
  clicks,
  impressions: 1000,
  ctr: clicks / 1000,
  position: 5,
})
const run = (name, rows, params = {}) =>
  runReport(
    `search.${name}`,
    { ...window, ...params },
    {
      now: new Date('2026-12-13T00:00:00Z'),
      google: {
        accessToken: 'fixture-only',
        fetch: async (_url, init) => {
          const reply = rows(JSON.parse(init.body))
          return reply instanceof Response
            ? reply
            : Response.json({ rows: reply })
        },
      },
    },
  )

test('native classification distinguishes an absent class from an observed zero', async () => {
  const split = (current, prior) =>
    run('branded-split', (b) =>
      b.dimensions[0] === 'brandedClassification'
        ? b.startDate === window.startDate
          ? current
          : prior
        : [],
    )
  const complete = [row('BRANDED', 80), row('NON_BRANDED', 50)]
  const missing = await split([row('BRANDED', 80)], complete)
  const t = missing.data.totals
  assert.equal(t.branded.current.clicks, 80)
  assert.equal(t.nonBranded.current, null)
  assert.equal(t.nonBranded.change, null)
  assert.equal(t.brandedShareOfClicks.current, null)
  assert.deepEqual(missing.findings, [])
  assert.match(
    missing.coverage.reasons.join(' '),
    /Missing classification rows in the current window/,
  )
  const previous = await split(complete, [row('NON_BRANDED', 50)])
  assert.equal(previous.data.totals.branded.previous, null)
  assert.equal(previous.data.totals.brandedShareOfClicks.previous, null)
  assert.equal(previous.data.totals.nonBranded.change.clicks, 0)
  const zero = await split(
    [row('BRANDED', 80), row('NON_BRANDED', 0)],
    complete,
  )
  assert.equal(zero.data.totals.nonBranded.current.clicks, 0)
  assert.equal(zero.data.totals.nonBranded.change.clicksPct, -100)
  assert.equal(zero.data.totals.brandedShareOfClicks.current, 1)
  const noClicks = await split(
    [row('BRANDED', 0), row('NON_BRANDED', 0)],
    complete,
  )
  assert.equal(noClicks.data.totals.brandedShareOfClicks.current, null)
})

test('brand term fallback skips empty terms, blank queries and unobserved groups', async () => {
  assert.equal(brandTermsRegex(['-', ' - -  ', '  ']), null)
  assert.equal(
    brandTermsRegex(['-', 'North Fleet']).test('dispatch software'),
    false,
  )
  assert.equal(brandTermsRegex(['-', 'North Fleet']).test('north-fleet'), true)
  const fallback = (brandTerms, rows) =>
    run('branded-split', (b) => (b.dimensions[0] === 'query' ? rows : []), {
      brandTerms,
    })
  const rows = [
    row(['', 'https://example.com/'], 500),
    row(['dispatch software', 'https://example.com/'], 16),
  ]
  const r = await fallback(['-', 'North Fleet'], rows)
  assert.equal(r.data.method, 'brand-terms')
  assert.equal(r.data.totals.branded.current, null)
  assert.equal(r.data.totals.nonBranded.current.clicks, 16)
  assert.equal(r.data.totals.brandedShareOfClicks.current, null)
  assert.equal((await fallback(['-'], rows)).coverage.status, 'unavailable')
  assert.equal(
    (await fallback(['North Fleet'], [])).coverage.status,
    'unavailable',
  )
})

const daily = Array.from({ length: 14 }, (_, i) =>
  row(`2026-11-${String(i + 9).padStart(2, '0')}`, i < 7 ? 8 : 1),
)
test('duplicate or invalid days cannot stand in for missing surface observations', async () => {
  for (const replacement of [row('2026-11-20', 700), row('2026-11-21x', 700)]) {
    const rows = daily.with(12, replacement)
    const r = await run(
      'surfaces',
      (b) => (b.dimensions[0] === 'date' ? rows : []),
      { surfaces: ['web'] },
    )
    const surface = r.data.surfaces[0]
    assert.equal(surface.change, null)
    assert.equal(
      surface.daysObserved.current,
      replacement.keys[0] === '2026-11-20' ? 5 : 6,
    )
    assert.equal(surface.current.clicks, surface.daysObserved.current)
    assert.deepEqual(r.findings, [])
    assert.match(
      r.coverage.reasons.join(' '),
      /repeated, invalid or out-of-range/,
    )
  }
})

test('non-Web top-page HTTP 400 preserves daily data, while auth and Web request errors propagate', async () => {
  const surfaces = (failed, status) =>
    run(
      'surfaces',
      (b) =>
        b.dimensions[0] === 'date'
          ? daily
          : b.type === failed
            ? new Response('{}', { status })
            : [row('https://example.com/')],
      { surfaces: ['web', 'image'] },
    )
  const r = await surfaces('image', 400)
  assert.equal(r.data.surfaces[0].topPages.length, 1)
  assert.deepEqual(r.data.surfaces[1].topPages, [])
  assert.equal(r.data.surfaces[1].current.clicks, 7)
  assert.equal(r.data.surfaces[1].change.clicks, -49)
  assert.equal(r.data.requests, 4)
  assert.match(
    r.coverage.reasons.join(' '),
    /image: Google rejected the top-page breakdown/,
  )
  await assert.rejects(surfaces('web', 400), /HTTP 400/)
  await assert.rejects(surfaces('image', 403), /HTTP 403/)
})

test('hourly parsing rejects impossible dates, incomplete timestamps, sub-hour records and invalid offsets', () => {
  const invalid = [
    '2026-11-31T24:garbage',
    '2026-11-31T10:00',
    '2026-11-30T24:00',
    '2026-11-30T12:34',
    '2026-11-30T10:00:00-99:00',
    '2026-11-30T10:00junk',
  ]
  const valid = [
    '2026-11-29T03',
    '2026-11-29T04:00',
    '2026-11-29T05:00:00-08:00',
    '2026-11-29T06:00:00.000Z',
  ]
  const a = analyzeHourly(
    [...invalid, ...valid].map((hour) => ({ hour, clicks: 3, impressions: 4 })),
  )
  assert.equal(a.latestHour, valid.at(-1))
  assert.equal(a.skipped, invalid.length)
  assert.equal(a.latest24h.hoursWithData, 4)
  assert.equal(a.change, null)
  assert.deepEqual(a.findings, [])
})

test('surface shares reconcile on common dates without implying a missing day had zero traffic', async () => {
  const read = (missing) =>
    run(
      'surfaces',
      (b) => {
        if (b.dimensions[0] === 'page') return []
        const clicks = { web: 90, image: 12, discover: 10, webMultimodal: 3 }[
          b.type
        ]
        return daily.flatMap((r) =>
          r.keys[0] === '2026-11-21' && b.type === 'discover'
            ? missing
              ? []
              : [row(r.keys[0], 0)]
            : [row(r.keys[0], clicks)],
        )
      },
      { surfaces: ['web', 'image', 'discover', 'webMultimodal'] },
    )
  const partial = await read(true)
  const d = partial.data
  assert.equal(d.totalClicks, 774)
  assert.deepEqual(d.surfaces[2].gaps.current, {
    missingCount: 1,
    firstMissing: ['2026-11-21'],
  })
  assert.equal(d.surfaces[2].change, null)
  assert.equal(d.commonDays.days, 6)
  assert.equal(d.commonDays.totalClicks, 672)
  assert.deepEqual(
    d.commonDays.surfaces.map((x) => x.clicks),
    [540, 72, 60],
  )
  assert.equal(d.commonDays.surfaces[0].shareOfClicks, 0.8036)
  assert.equal(d.surfaces[0].shareOfClicks, 0.814)
  const zero = await read(false)
  assert.equal(zero.data.commonDays.days, 7)
  assert.equal(zero.data.commonDays.totalClicks, 774)
  assert.equal(zero.data.surfaces[2].change.clicks, -10)
  assert.equal(zero.data.surfaces[2].change.clicksPct, -14.3)
})

test('service interruptions retain unaffected surfaces and page failures retain the daily read', async () => {
  for (const problem of [
    'HTTP 429',
    'HTTP 503',
    'GOOGLE_RESPONSE',
    'CONNECTION',
  ]) {
    const report = await run(
      'surfaces',
      (b) => {
        if (
          b.type === 'image' ||
          (b.type === 'web' && b.dimensions[0] === 'page')
        ) {
          if (problem === 'CONNECTION')
            throw new TypeError('private error marker')
          if (problem === 'GOOGLE_RESPONSE')
            return [{ private: 'private error marker' }]
          return new Response('private error marker', {
            status: Number(problem.slice(5)),
          })
        }
        return daily
      },
      { surfaces: ['image', 'web'] },
    )
    const d = report.data
    assert.equal(d.requests, 3)
    assert.deepEqual(
      d.failures.map((x) => [x.surface, x.read, x.code]),
      [
        ['image', 'daily', problem],
        ['web', 'pages', problem],
      ],
    )
    assert.equal(d.surfaces[0].current, null)
    assert.equal(d.surfaces[1].current.clicks, 7)
    assert.equal(d.surfaces[1].topPagesAvailable, false)
    assert.equal(d.commonDays.totalClicks, null)
    assert.deepEqual(
      d.commonDays.surfaces.map((s) => s.shareOfClicks),
      [null, null],
    )
    assert.equal(report.coverage.status, 'partial')
    assert.doesNotMatch(JSON.stringify(report), /private error marker/)
  }
  const empty = await run(
    'surfaces',
    () => new Response('{}', { status: 503 }),
    { surfaces: ['web'] },
  )
  assert.equal(empty.coverage.status, 'unavailable')
  const zeros = await run(
    'surfaces',
    (b) =>
      b.dimensions[0] === 'date'
        ? daily.map((r) => ({ ...r, clicks: 0, impressions: 0, ctr: 0 }))
        : [],
    { surfaces: ['web'] },
  )
  assert.equal(zeros.coverage.status, 'partial')
  assert.equal(zeros.data.commonDays.totalClicks, 0)
  assert.equal(zeros.data.commonDays.surfaces[0].shareOfClicks, null)
})

test('ambiguous hours cannot inflate totals or move the comparison endpoint', () => {
  const rows = Array.from({ length: 24 * 8 }, (_, i) => ({
    hour: new Date(Date.UTC(2026, 10, 2, i)).toISOString().slice(0, 13),
    clicks: 1,
    impressions: 5,
  }))
  const a = analyzeHourly([
    ...rows,
    { ...rows.at(-1), clicks: 800, impressions: 900 },
  ])
  assert.equal(a.change, null)
  assert.equal(a.latest24h.to, '2026-11-09T23:00')
  assert.equal(a.latest24h.clicks, 23)
  assert.equal(a.daily.at(-1).hours, 23)
  assert.deepEqual(a.repeatedHours, ['2026-11-09T23'])
  assert.deepEqual(a.missingHours.latest24h, a.repeatedHours)
  assert.equal(a.profile[23].days, 7)
  assert.equal(a.profile[23].avgClicks, 1)
  const b = analyzeHourly([...rows, rows[50]])
  assert.equal(b.change.clicks, 0)
  assert.deepEqual(b.missingHours.weekEarlier, [])
})

test('hourly rejects stale and unfinished clock labels with or without an offset', async () => {
  const r = await runReport(
    'search.hourly',
    { site: window.site },
    {
      now: new Date('2026-12-09T00:15:00Z'),
      google: {
        accessToken: 'fixture',
        fetch: async () =>
          Response.json({
            rows: [
              '2026-11-01T01',
              '2026-12-08T15',
              '2026-12-08T16',
              '2026-12-08T19',
              '2026-12-09T00',
            ].map((key) => row(key)),
          }),
      },
    },
  )
  assert.equal(r.data.latestHour, '2026-12-08T15')
  assert.equal(r.data.latest24h.hoursWithData, 1)
  assert.match(r.coverage.reasons.join(' '), /outside the requested/)
})

// Search and reporting share the same six-read overview, so exercise both
// paths via the registry rather than testing only the aggregation helpers.
const target = 'https://example.com/blog/pricing'
function derived(id, respond, params = window) {
  return runReport(id, params, {
    now: new Date('2026-12-13T00:00:00Z'),
    google: {
      accessToken: 'fixture-only',
      fetch: async (_url, init) => {
        const b = JSON.parse(init.body)
        const reply = respond(b)
        return reply instanceof Response
          ? reply
          : Response.json({ rows: reply })
      },
    },
  })
}
function observations(b) {
  const clicks = b.startDate === window.startDate ? 0 : 10
  if (b.dimensions[0] === 'date') {
    const days = []
    for (
      let stamp = Date.parse(b.startDate);
      stamp <= Date.parse(b.endDate);
      stamp += 86400000
    )
      days.push(row(new Date(stamp).toISOString().slice(0, 10), clicks))
    return days
  }
  return [row(b.dimensions[0] === 'page' ? target : 'pricing', clicks)]
}
function methodOnly(r) {
  assert.equal(r.coverage.status, 'complete')
  assert.deepEqual(coverageGaps(r.coverage), [])
  assert.deepEqual(r.coverage.reasons, r.coverage.notes)
  assert.match(r.coverage.notes.join(' '), /anonymized/)
}
for (const id of ['search.overview', 'reporting.summary']) {
  test(`${id} retains measured zeros and excludes repeated or out-of-range dates`, async () => {
    const full = await derived(id, observations)
    methodOnly(full)
    assert.equal(full.data.totals.current.clicks, 0)
    assert.equal(full.data.totals.change.clicks, -70)
    for (const replacement of ['2026-11-15', '2026-11-22']) {
      const partial = await derived(id, (b) => {
        const values = observations(b)
        if (b.startDate === window.startDate && b.dimensions[0] === 'date')
          values[0] = row(replacement, 999)
        return values
      })
      assert.equal(partial.coverage.status, 'partial')
      assert.match(
        coverageGaps(partial.coverage).join(' '),
        /Date series incomplete/,
      )
      assert.equal(partial.data.totals.current.clicks, 0)
      assert.equal(partial.data.totals.change, null)
      assert.deepEqual(partial.findings, [])
      if (id === 'search.overview') {
        assert.equal(partial.data.topPages[0].clicksChange, null)
        assert.deepEqual(partial.data.movers.pagesDown, [])
      } else assert.doesNotMatch(partial.data.text, /fell|rose|largest/)
    }
    const absent = await derived(id, () => [])
    assert.equal(absent.coverage.status, 'unavailable')
    assert.equal(absent.data.totals.current.clicks, null)
    assert.equal(absent.data.totals.change, null)
  })
}
test('zero impressions support click totals but no rate or position narrative', async () => {
  const r = await derived('reporting.summary', (b) =>
    observations(b).map((x) => ({
      ...x,
      clicks: 0,
      impressions: 0,
      position: 0,
      ctr: 0,
    })),
  )
  assert.equal(r.data.totals.current.clicks, 0)
  assert.equal(r.data.totals.current.ctr, null)
  assert.equal(r.data.totals.change.position, null)
  assert.doesNotMatch(r.data.text, /average position|average CTR/i)
})
test('row limits affect the sampled read only and cannot disappear into notes', async () => {
  const r = await derived(
    'search.overview',
    (b) =>
      b.dimensions[0] === 'query'
        ? Array.from({ length: 8 }, (_, i) => row(`q${i}`))
        : observations(b),
    { ...window, maxRows: 8 },
  )
  assert.equal(r.coverage.status, 'partial')
  assert.match(coverageGaps(r.coverage).join(' '), /Row limit reached.*query/)
  assert.equal(r.data.totals.change.clicks, -70)
  const dailyCap = await derived('search.overview', observations, {
    ...window,
    maxRows: 7,
  })
  assert.equal(dailyCap.data.totals.change, null)
  const extra = await derived('search.overview', (b) =>
    b.dimensions[0] === 'query' && b.startDate === window.startDate
      ? [row('new', 100), ...observations(b)]
      : observations(b),
  )
  assert.equal(extra.data.topQueries[0].clicksChange, null)
  assert.equal(extra.coverage.status, 'partial')
  assert.match(coverageGaps(extra.coverage).join(' '), /matching key/)
})
test('month-review checks previous month and year-ago dates independently', async () => {
  const params = { site: window.site, month: '2026-11' }
  const full = await derived('reporting.month-review', observations, params)
  methodOnly(full)
  const r = await derived(
    'reporting.month-review',
    (b) =>
      b.dimensions[0] === 'date' && b.startDate === '2026-10-01'
        ? observations(b).slice(1)
        : observations(b),
    params,
  )
  assert.equal(r.data.totals.previousMonth.clicks, 300)
  assert.equal(r.data.totals.vsPreviousMonth, null)
  assert.equal(r.data.totals.vsYearAgo.clicks, 0)
  assert.deepEqual(r.data.segments, [])
  assert.equal(r.coverage.status, 'partial')
})
const baseline = [0, 0, 0].map((n, i) => row([`query ${i}`, target], n))
for (const id of [
  'search.quick-wins',
  'search.ctr-gaps',
  'reporting.action-list',
  'reporting.month-plan',
]) {
  test(`${id} separates a zero CTR baseline from a missing one`, async () => {
    const read = (pairs) =>
      derived(id, (b) => (b.dimensions.length === 2 ? pairs : [row(target)]))
    const zero = await read(baseline)
    methodOnly(zero)
    if (zero.data.ctrCurve)
      assert.deepEqual(zero.data.ctrCurve, [
        { position: 5, medianCtr: 0, samples: 3 },
      ])
    const missing = await read([
      ...baseline,
      { ...row(['uncovered', target], 1), position: 7 },
    ])
    assert.equal(missing.coverage.status, 'partial')
    assert.match(
      coverageGaps(missing.coverage).join(' '),
      /excluded 1 eligible row/,
    )
    const repeated = await read([...baseline, baseline[0]])
    assert.match(
      coverageGaps(repeated.coverage).join(' '),
      /repeated query x page/,
    )
    if (repeated.data.ctrCurve) assert.deepEqual(repeated.data.ctrCurve, [])
  })
}
test('an unmatched page cannot produce a negative segment change or an invented refresh loss', async () => {
  const missing = 'https://example.com/blog/older'
  const segments = await derived(
    'search.segment-trends',
    (b) => {
      const previous = b.startDate !== window.startDate
      if (b.dimensions[0] === 'page')
        return previous ? [row(missing, 999), row(target)] : [row(target)]
      if (b.dimensions[0] === 'query')
        return previous ? [row('demo', 500), row('pricing')] : [row('pricing')]
      return [row('other')]
    },
    { ...window, queryGroups: { brandTerms: ['brand'] } },
  )
  assert.equal(segments.coverage.status, 'partial')
  assert.equal(segments.data.segments[0].change.clicks, 0)
  assert.equal(segments.data.querySegments.intent.matched[0].change.clicks, 0)
  assert.equal(segments.data.querySegments.intent.previous[0].clicks, 510)
  assert.deepEqual(segments.findings, [])
  const refresh = await derived('search.refresh-queue', (b) =>
    b.dimensions.length === 2
      ? [row(['pricing', target])]
      : [row(b.startDate === window.startDate ? target : missing)],
  )
  const candidate = refresh.data.rows[0]
  assert.equal(candidate.components.lostClicks, null)
  assert.equal(candidate.components.ctrClickGap, null)
  assert.equal(candidate.components.strikingImpressions, 1000)
})

function referrals(alter) {
  const { startDate, endDate } = window
  return derived(
    'search.ai-referrals',
    (b) => {
      const prior = b.dateRanges[0].startDate !== startDate
      const channel = b.dimensions.length === 1
      const source = prior ? 'claude.ai' : 'chatgpt.com'
      const dimensions = channel ? [source] : [source, '/pricing']
      const reply = {
        rowCount: 1,
        rows: [
          {
            dimensionValues: dimensions.map((value) => ({ value })),
            metricValues: ['20', '10', '1'].map((value) => ({ value })),
          },
        ],
      }
      const data = alter({ prior, channel, reply }) ?? reply
      return data instanceof Response ? data : Response.json(data)
    },
    { property: '123', startDate, endDate },
  )
}
test('AI referrals preserve true zero and suppress change on omitted or incomplete GA4 totals', async () => {
  const complete = await referrals(() => {})
  assert.equal(complete.coverage.status, 'complete')
  assert.equal(complete.data.byAssistant[0].previousSessions, 0)
  assert.equal(complete.data.byAssistant[0].sessionsChange, 20)
  for (const [change, pattern] of [
    [{ rowCount: undefined }, /row count/],
    [{ rowCount: 20 }, /1 of 20/],
    [{ metadata: { subjectToThresholding: true } }, /threshold/],
    [{ metadata: { samplingMetadatas: [{}] } }, /sampling/],
    [{ metadata: { dataLossFromOtherRow: true } }, /grouped/],
  ]) {
    const limited = await referrals(({ prior, channel, reply }) =>
      prior || channel ? reply : { ...reply, ...change },
    )
    assert.equal(limited.coverage.status, 'partial')
    assert.match(coverageGaps(limited.coverage).join(' '), pattern)
    assert.equal(limited.data.totals.current.sessions, 20)
    assert.equal(
      limited.data.byAssistant.find((r) => r.assistant === 'Claude').sessions,
      null,
    )
    assert(limited.data.byAssistant.every((r) => r.sessionsChange === null))
    assert.equal(limited.data.channel.sessionsChange, 0)
    assert.equal(limited.data.reconciliation.difference, null)
    assert.equal(limited.data.reconciliation.onlyInChannel, null)
    assert.doesNotMatch(limited.data.reconciliation.line, /difference [0-9]/)
  }
})
test('GA4 gaps in previous reads preserve valid current comparisons, never invent prior zeros', async () => {
  const previous = await referrals(({ prior }) =>
    prior ? { rows: [] } : undefined,
  )
  assert.equal(previous.data.channel.previousSessions, null)
  assert.equal(previous.data.channel.sessionsChange, null)
  assert.equal(previous.data.byAssistant[0].previousSessions, null)
  assert.equal(previous.data.byAssistant[0].sessionsChange, null)
  assert.equal(previous.data.totals.previous.sessions, null)
  assert.equal(previous.data.reconciliation.difference, 0)
  const channelLost = await referrals(({ prior, channel }) =>
    !prior && channel ? { rows: [] } : undefined,
  )
  assert.equal(channelLost.data.channel.sessions, null)
  assert.equal(channelLost.data.reconciliation.channelSessions, null)
  assert.equal(channelLost.data.reconciliation.onlyInSourceList, null)
  assert.equal(channelLost.data.byAssistant[0].sessionsChange, 20)
  const zero = await referrals(() => ({ rows: [], rowCount: 0 }))
  assert.equal(zero.data.totals.current.sessions, 0)
  assert.equal(zero.data.channel.sessions, 0)
  assert.equal(zero.data.reconciliation.difference, null)
})

test('optional failures preserve independent observations without exposing upstream text', async () => {
  const outage = () => new Response('private error marker', { status: 503 })
  const r = await derived('search.overview', (b) =>
    b.dimensions[0] === 'page' ? outage() : observations(b),
  )
  assert.equal(r.coverage.status, 'partial')
  assert.equal(r.data.totals.change.clicks, -70)
  assert.deepEqual(r.data.topPages, [])
  assert.doesNotMatch(JSON.stringify(r), /private error marker/)
  const limited = await referrals(({ channel }) =>
    channel ? outage() : undefined,
  )
  assert.equal(limited.data.channel.sessions, null)
  assert.equal(limited.data.byAssistant[0].sessionsChange, 20)
  assert.equal(limited.coverage.status, 'partial')
  assert.doesNotMatch(JSON.stringify(limited), /private error marker/)
  await assert.rejects(
    referrals(({ channel }) =>
      channel ? new Response('', { status: 403 }) : undefined,
    ),
    /HTTP 403/,
  )
  await assert.rejects(
    derived('search.overview', () => new Response('', { status: 403 })),
    /HTTP 403/,
  )
})

test('event attribution caveats stay visible without marking fully covered samples partial', async () => {
  for (const id of [
    'search.update-impact',
    'search.update-winners-losers',
    'search.before-after',
  ]) {
    const event =
      id === 'search.before-after'
        ? { changeDate: '2026-11-16', urls: [target] }
        : { updateDate: '2026-11-16' }
    const r = await derived(id, observations, {
      site: window.site,
      days: 3,
      ...event,
    })
    methodOnly(r)
    assert.match(r.coverage.notes.join(' '), /Timing coincidence/)
  }
})

test('AI traffic excludes private paths from the landing table, preserves aggregate counts and hides source details', async () => {
  for (const path of ['/pricing?token=secret#email', '/users/private-name']) {
    const result = await referrals(({ reply, channel, prior }) => {
      if (!prior)
        reply.rows[0].dimensionValues[0].value =
          'https://chatgpt.com/?token=secret'
      if (!channel) reply.rows[0].dimensionValues[1].value = path
    })
    assert.doesNotMatch(JSON.stringify(result), /secret|private-name/)
    assert.equal(result.data.totals.current.sessions, 20)
    if (path.startsWith('/users')) {
      assert.deepEqual(result.data.landingPages, [])
      assert.equal(result.coverage.status, 'partial')
    } else assert.equal(result.data.landingPages[0].landingPage, '/pricing')
  }
  const result = await referrals(({ reply, channel }) => {
    if (channel)
      reply.rows[0].dimensionValues[0].value = 'private-name@chatgpt.com'
  })
  assert.doesNotMatch(JSON.stringify(result), /private-name/)
  assert.equal(result.coverage.status, 'partial')
})
