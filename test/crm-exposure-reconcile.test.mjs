import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

const deny = async () => assert.fail('Unexpected provider request')
const ctx = {
  now: new Date('2026-12-13T00:00:00Z'),
  env: {},
  fetch: deny,
  google: { accessToken: 'unused', fetch: deny },
}
const entries = [
  'shop.example/a',
  'docs.example/a',
  'shop.example/b',
  'shop.example/c',
  'shop.example/d',
  'shop.example/e',
  'shop.example/f',
]

// The first four paths declined on both measures. Path d had more clicks,
// e had equal clicks, and f improved its impression-weighted position.
// Omit accidental ties in search evidence by using exact integer averages.
function sample(seed) {
  let state = seed
  const draw = (count) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * count)
  }
  const previousPages = []
  const pages = []
  const contacts = []
  const buyers = []
  const deals = []
  const ownership = []
  function addContact(index, source, stage) {
    const slot = contacts.length
    contacts.push({
      id: `private_contact_${slot}`,
      createdAt: new Date(Date.UTC(2026, 10, 1 + slot)).toISOString(),
      landingPage: `https://${entries[index]}/?tag=private_campaign`,
      source,
      stage,
      dealIds: [],
    })
    buyers.push({
      index,
      eligible:
        source === 'ORGANIC_SEARCH' &&
        ['sql', 'opportunity', 'customer'].includes(stage),
    })
  }
  function addDeal(slots, cents, status = 'open') {
    const id = `private_deal_${deals.length}`
    for (const slot of slots) contacts[slot].dealIds.push(id, id)
    deals.push({ id, currency: 'USD', amount: cents / 100, status })
    // Slots encode creation order, independent of import order and channel.
    if (status === 'open')
      ownership.push({
        first: Math.min(...slots),
        last: Math.max(...slots),
        cents,
      })
  }

  entries.forEach((key, index) => {
    const page = `https://${key}`
    const variant = `${page}/?source=private_variant`
    previousPages.push(
      { page, clicks: 60, impressions: 500, position: 5 },
      { page: variant, clicks: 40, impressions: 500, position: 5 },
    )
    // A simple average of positions 2 and 10 would understate the
    // decline. The two current variants receive 1/4 and 3/4 of impressions.
    pages.push(
      { page, clicks: 40, impressions: 250, position: 2 },
      {
        page: variant,
        clicks: index === 4 ? 80 : index === 5 ? 60 : 50,
        impressions: 750,
        position: index === 6 ? 2 : 10,
      },
    )
    addContact(index, 'ORGANIC_SEARCH', 'sql')
    addDeal([index], index < 2 ? 50025 : 10000 + 100 * index)
  })
  addContact(2, 'PAID_SEARCH', 'customer')
  addContact(3, 'ORGANIC_SEARCH', 'lead')
  addContact(4, 'ORGANIC_SEARCH', 'opportunity')
  addContact(5, 'AI_REFERRALS', 'sql')
  addContact(6, 'ORGANIC_SEARCH', 'customer')
  addDeal([7, 2, 2], 14999)
  addDeal([8, 3], 8301)
  addDeal([2, 3, 4], 13333)
  addDeal([2, 3], 17513, 'won')
  addDeal([3, 2], 92345, 'lost')
  for (let i = 0; i < 24; i++) {
    const slots = Array.from({ length: 1 + draw(5) }, () => 2 + draw(10))
    addDeal(slots, 1 + draw(20000), ['open', 'open', 'won', 'lost'][draw(4)])
  }
  return {
    input: {
      provider: 'offline',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      offline: {
        complete: true,
        contacts: contacts.reverse(),
        deals: deals.reverse(),
      },
      pages,
      previousPages,
      qualifiedStage: 'sql',
      currency: 'USD',
    },
    expected(method) {
      const cents = entries.map(() => 0)
      for (const deal of ownership) {
        const buyer =
          buyers[method === 'first-contact' ? deal.first : deal.last]
        if (buyer.eligible) cents[buyer.index] += deal.cents
      }
      return {
        total: cents.slice(0, 4).reduce((sum, n) => sum + n, 0) / 100,
        byPage: new Map(cents.slice(0, 4).map((n, i) => [entries[i], n / 100])),
      }
    },
  }
}

test('organic exposure reconciles one credit per deal across aliases, sources, stages, ownership rules and display limits', async () => {
  for (let seed = 1; seed <= 8; seed++) {
    const { input, expected } = sample(seed)
    for (const attribution of ['first-contact', 'last-contact']) {
      const { total, byPage } = expected(attribution)
      for (const organicOnly of [false, true]) {
        for (const limit of [2, 20]) {
          const { data } = await runReport(
            'crm.organic-pipeline',
            { ...input, attribution, organicOnly, limit },
            ctx,
          )
          const rows = data.rankingExposure
          assert.equal(data.rankingExposureTotal, 4)
          assert.equal(rows.length, Math.min(4, limit))
          assert.deepEqual(
            rows.map((r) => r.qualifiedOpenPipeline),
            [...byPage.values()].sort((a, b) => b - a).slice(0, limit),
          )
          const visible = new Set()
          for (const row of rows) {
            const key = row.host + row.path
            assert.equal(row.qualifiedOpenPipeline, byPage.get(key))
            visible.add(key)
            assert.deepEqual(
              [
                row.previousClicks,
                row.clicks,
                row.previousPosition,
                row.position,
              ],
              [100, 90, 5, 8],
            )
          }
          assert.equal(visible.size, rows.length)
          assert.doesNotMatch(JSON.stringify(data), /private_/)
          const review = data.exposureReview
          assert.equal(review.organicPages, 7)
          assert.equal(review.comparedPages, 7)
          assert.equal(review.exposedPages, 4)
          assert.equal(review.observedPipeline, total)
          assert.equal(review.status, 'complete')
        }
      }
    }
  }
})
