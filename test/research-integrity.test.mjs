import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

const env = { DATAFORSEO_LOGIN: 'fixture', DATAFORSEO_PASSWORD: 'fixture' }
const organic = (domain, rank) => ({
  type: 'organic',
  rank_group: rank,
  url: `https://${domain}/`,
})
const sample = (payload) =>
  Response.json({
    status_code: 20000,
    tasks: [{ status_code: 20000, result: [payload] }],
  })
const cli = { keyword: 'train fares', allowPaid: true }

test('SERP missing rows and malformed hits cannot become negative rank evidence', async () => {
  for (const data of [
    {},
    { items: [null] },
    { items: [organic('rail.example', 0)] },
    { items: [organic('rail.example', 1.5)] },
    { items: [{ type: 'organic', rank_group: 1, url: 'invalid' }] },
  ]) {
    await assert.rejects(
      runReport('keywords.serp', cli, { env, fetch: async () => sample(data) }),
      { code: 'DATAFORSEO_RESPONSE' },
    )
  }
  const empty = await runReport('keywords.serp', cli, {
    env,
    fetch: async () => sample({ items: [] }),
  })
  assert.equal(empty.coverage.status, 'unavailable')
  const features = await runReport('keywords.serp', cli, {
    env,
    fetch: async () => sample({ items: [{ type: 'people_also_ask' }] }),
  })
  assert.deepEqual(features.data.features, ['people_also_ask'])
  assert.ok(
    features.coverage.reasons.some((s) => s.includes('No organic rows')),
  )
  const good = await runReport('keywords.serp', cli, {
    env,
    fetch: async () => sample({ items: [organic('rail.example', 2)] }),
  })
  assert.equal(good.data.organic[0].domain, 'rail.example')
})

test('a malformed competitor rank preserves the prior successful baseline and already completed tasks', async () => {
  const storeMap = new Map()
  const store = {
    read: async (k) => storeMap.get(k),
    write: async (k, v) => storeMap.set(k, v),
  }
  const input = {
    target: 'loft.example',
    competitors: ['rail.example'],
    keywords: ['brackets', 'track'],
    checkPages: 0,
    allowPaid: true,
  }
  let phase = 0
  const ctx = {
    env,
    store,
    fetch: async (_, init) => {
      const term = JSON.parse(init.body)[0].keyword
      const rank = term === 'track' && phase === 1 ? null : 5 - phase
      return sample({
        items: [organic('loft.example', 1), organic('rail.example', rank)],
      })
    },
  }
  const run = () => runReport('competitors.monitor', input, ctx)
  const original = await run()
  assert.equal(original.data.savedBaseline, true)
  phase++
  const broken = await run()
  assert.deepEqual(broken.data.failures, [
    { item: 'track', code: 'DATAFORSEO_RESPONSE' },
  ])
  assert.equal(broken.data.observations.length, 2)
  assert.ok(broken.data.observations.every((o) => o.keyword === 'brackets'))
  phase++
  const recovered = await run()
  const pages = recovered.data.observations.filter(
    (o) => o.domain === 'rail.example',
  )
  assert.deepEqual(
    pages.map((o) => [o.keyword, o.previous.position, o.rankGain]),
    [
      ['brackets', 4, 1],
      ['track', 5, 2],
    ],
  )
})

test('Ahrefs rejects future top-page dates during the preview and execution before requests', async () => {
  let requests = 0
  const ctx = {
    now: new Date('2026-06-30T00:00:00Z'),
    env: {},
    fetch: async () => {
      requests++
      throw new Error('unexpected request')
    },
  }
  for (const dryRun of [true, false]) {
    await assert.rejects(
      runReport(
        'competitors.top-pages',
        {
          target: 'rail.example',
          provider: 'ahrefs',
          date: '2026-07-01',
          dryRun,
        },
        ctx,
      ),
      { code: 'INVALID_INPUT' },
    )
  }
  assert.equal(requests, 0)
})
