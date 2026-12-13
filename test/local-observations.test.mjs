import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalStore, runReport } from '../dist/index.js'

const observedOn = '2026-10-28'
const now = new Date('2026-11-01T02:00:00Z')
const placeId = 'ChIJMill',
  rival = 'ChIJHill'
const data = {
  keyword: 'bike repair',
  placeId,
  latitude: 42,
  longitude: -73,
  radiusKm: 2,
}
const cells = [
  {
    row: 1,
    col: 1,
    organic: [
      { rank: 3, placeId },
      { rank: 1, placeId: rival },
    ],
  },
  { row: 1, col: 2, complete: true, organic: [{ rank: 1, placeId: rival }] },
  { row: 2, col: 0, organic: [{ rank: 1, placeId: rival }] },
  { row: 2, col: 2, organic: [{ rank: 7, placeId }] },
]
const base = { placeId, competitors: [rival, 'ChIJTown'] }
const profiles = [
  { placeId, reviews: 80, rating: 4.6 },
  { placeId: rival, reviews: 120, rating: 4.3 },
]
function offline(t) {
  const fetch = t.mock.fn(async () => {
    throw Error('network forbidden')
  })
  t.after(() => assert.equal(fetch.mock.callCount(), 0))
  return { now, fetch, env: {} }
}
test('offline grid counts only measured cells and explicitly transcribed misses', async (t) => {
  const ctx = offline(t)
  const input = { ...data, supplied: { observedOn, cells } }
  const r = await runReport('local.maps-grid', input, ctx)
  const d = r.data
  assert.deepEqual(
    [
      d.requested,
      d.measured,
      d.found,
      d.top3,
      d.meanRankWhenFound,
      d.unknown,
      d.notInSample,
    ],
    [9, 3, 2, 1, 5, 6, 1],
  )
  assert.deepEqual(
    [d.provider, d.costUsd, d.observedOn],
    ['supplied', 0, observedOn],
  )
  assert.equal(d.rivals[0].top3Points, 2)
  assert.equal(d.cells[4].top[0].placeId, rival)
  assert.equal(d.cells[0].recorded, false)
  assert.equal(d.cells[5].state, 'not-in-sample')
  assert.equal(d.cells[6].state, 'unknown')
  const preview = await runReport(
    'local.maps-grid',
    { ...input, dryRun: true },
    ctx,
  )
  assert.deepEqual(preview.data.calls, [])
  const missing = await runReport(
    'local.maps-grid',
    {
      ...data,
      allowPaid: true,
      supplied: {
        observedOn,
        cells: [
          {
            row: 1,
            col: 1,
            complete: true,
            organic: [{ rank: 1, placeId: null }],
          },
        ],
      },
    },
    ctx,
  )
  assert.equal(missing.coverage.status, 'unavailable')
  assert.equal(missing.data.meanRankWhenFound, null)
})
test('offline profiles compare to the target, keep zeros, reject inferred matches and unknown baselines', async (t) => {
  const ctx = offline(t)
  const run = (ps, extra = {}) =>
    runReport(
      'local.business-profiles',
      { ...base, supplied: { observedOn, profiles: ps }, ...extra },
      ctx,
    )
  const r = await run([...profiles].reverse())
  assert.deepEqual(
    [r.data.provider, r.data.observedOn, r.data.costUsd],
    ['supplied', observedOn, 0],
  )
  const [, other, missing] = r.data.profiles
  assert.equal(other.reviewDifferenceFromTarget, 40)
  assert.equal(other.ratingDifferenceFromTarget, -0.3)
  assert.equal(missing.matched, false)
  assert.equal(missing.reviews, null)
  assert.equal(
    (await run([profiles[1]])).data.profiles[1].ratingDifferenceFromTarget,
    null,
  )
  assert.equal(
    (await run([{ placeId, reviews: 0 }, profiles[1]])).data.profiles[1]
      .reviewDifferenceFromTarget,
    120,
  )
  assert.deepEqual((await run(profiles, { dryRun: true })).data.calls, [])
})
test('malformed and ambiguous offline captures never fall back to paid research', async (t) => {
  const ctx = offline(t)
  for (const values of [
    [],
    [cells[0], cells[0]],
    [{ ...cells[0], row: 3 }],
    [{ ...cells[0], organic: [{ placeId, rank: 21 }] }],
    [
      {
        ...cells[0],
        organic: [
          { placeId, rank: 2 },
          { placeId: rival, rank: 2 },
        ],
      },
    ],
    [
      {
        ...cells[0],
        organic: [
          { placeId, rank: 1 },
          { placeId, rank: 2 },
        ],
      },
    ],
  ]) {
    await assert.rejects(
      runReport(
        'local.maps-grid',
        { ...data, allowPaid: true, supplied: { observedOn, cells: values } },
        ctx,
      ),
    )
  }
  for (const values of [
    [],
    [{ placeId }],
    [profiles[0], profiles[0]],
    [{ placeId: 'other', rating: 2 }],
    [{ placeId, rating: 6 }],
    [{ placeId, reviews: -1 }],
    [{ placeId, website: 'https://a:b@example.com' }],
  ]) {
    await assert.rejects(
      runReport(
        'local.business-profiles',
        {
          ...base,
          allowPaid: true,
          supplied: { observedOn, profiles: values },
        },
        ctx,
      ),
    )
  }
  await assert.rejects(
    runReport(
      'local.maps-grid',
      { ...data, supplied: { observedOn: '2026-11-02', cells } },
      ctx,
    ),
  )
})
test('malformed provider ranks do not become organic misses, duplicate targets remain unknown', async () => {
  const env = { DATAFORSEO_LOGIN: 'fixture', DATAFORSEO_PASSWORD: 'fixture' }
  for (const rank_group of [null, 0, 2.5, 3]) {
    const items = [
      { type: 'maps_search', place_id: rival, rank_group: 1 },
      { type: 'maps_search', place_id: placeId, rank_group },
    ]
    if (rank_group === 3) items.push({ ...items[1], rank_group: 4 })
    const r = await runReport(
      'local.maps-grid',
      { ...data, allowPaid: true },
      {
        env,
        fetch: async () =>
          Response.json({
            status_code: 20000,
            tasks: [{ status_code: 20000, result: [{ items }] }],
          }),
      },
    )
    assert.equal(r.data.unknown, 9)
    assert.equal(r.data.notInSample, 0)
  }
})
test('keyword removal normalizes whitespace like addition and keeps the other intent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-terms-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ctx = { ...offline(t), store: new LocalStore(dir) }
  const run = (action, keywords) =>
    runReport(
      'keywords.lists',
      { action, list: 'bike-repair-oct', keywords },
      ctx,
    )
  const r = await run('add', [
    'Bike repair',
    'bike  repair',
    'bike repair cost',
    'bike repair course',
  ])
  assert.equal(r.data.changed, 3)
  const next = await run('remove', ['  BIKE   REPAIR  Course '])
  assert.equal(next.data.changed, 1)
  assert.deepEqual(next.data.list.keywords, ['Bike repair', 'bike repair cost'])
})
test('saved list uses the same length limit as direct rank inputs before any provider work', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-terms-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ctx = { ...offline(t), store: new LocalStore(dir) }
  const keywords = ['ok', 'a'.repeat(81)]
  for (const action of ['add', 'remove']) {
    await runReport('keywords.lists', { action, list: 'week', keywords }, ctx)
    await assert.rejects(
      runReport(
        'keywords.live-rank',
        { domain: 'example.com', list: 'week', allowPaid: true },
        ctx,
      ),
      /80 characters/,
    )
  }
})
