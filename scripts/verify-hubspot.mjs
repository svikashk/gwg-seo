// Opt in with an authorized private app token. Aggregate-only output, no files
// or telemetry. The second report reuses the exact read responses in memory.
import assert from 'node:assert/strict'
import { runReport } from '../dist/index.js'

const token = process.env.HUBSPOT_ACCESS_TOKEN
if (!token) throw Error('Set an authorized read-only HUBSPOT_ACCESS_TOKEN.')
const endpoints = new Map([
  ['/crm/v3/objects/contacts/search', 'contacts'],
  ['/crm/v4/associations/contacts/deals/batch/read', 'associations'],
  ['/crm/v3/objects/deals/batch/read', 'deals'],
])
const selected = new Set()
const linked = new Set()
const responses = new Map()
const reads = []
let allowance = 25,
  reuse = false
const ctx = {
  env: { HUBSPOT_ACCESS_TOKEN: token },
  fetch: async (url, init) => {
    const u = new URL(url)
    const one = u.pathname.match(
      /^\/crm\/v4\/objects\/contacts\/(\d+)\/associations\/deals$/,
    )
    const endpoint = one ? 'association' : endpoints.get(u.pathname)
    assert.ok(
      endpoint &&
        u.origin === 'https://api.hubapi.com' &&
        (one
          ? selected.has(one[1]) &&
            u.search === '?limit=100' &&
            init?.method === 'GET'
          : !u.search && init?.method === 'POST'),
    )
    const params = one ? {} : JSON.parse(init.body)
    assert.ok(
      !params.properties?.some((k) =>
        /email|phone|firstname|lastname|address|name/i.test(k),
      ),
    )
    const key = JSON.stringify([u.pathname, init.body])
    if (responses.has(key)) return responses.get(key).clone()
    assert.ok(!reuse)
    if (endpoint === 'contacts') {
      assert.ok(
        Number.isInteger(params.limit) &&
          params.limit > 0 &&
          params.limit <= allowance,
      )
      allowance -= params.limit
    }
    if (endpoint === 'associations')
      assert.ok(
        params.inputs.length <= 25 &&
          params.inputs.every((i) => selected.has(i.id)),
      )
    if (endpoint === 'deals')
      assert.ok(params.inputs.every((i) => linked.has(i.id)))
    const response = await fetch(u, { ...init, redirect: 'error' })
    reads.push({ endpoint, status: response.status })
    if (response.ok) {
      const { results = [] } = await response.clone().json()
      if (endpoint === 'contacts')
        for (const row of results) selected.add(String(row.id))
      if (endpoint === 'association')
        for (const row of results) linked.add(String(row.toObjectId))
      if (endpoint === 'associations')
        for (const row of results)
          for (const dst of row.to || []) linked.add(String(dst.toObjectId))
      responses.set(key, response.clone())
    }
    return response
  },
}
const date = (n) =>
  new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)
const params = {
  startDate: date(90),
  endDate: date(1),
  maxContacts: 25,
  individualAssociations: true,
  ...(process.env.GWG_VERIFY_SUBSCRIPTIONS === '1'
    ? { conversionPageProperty: 'subscribed_from_url' }
    : {}),
}
try {
  for (const id of ['crm.organic-pipeline', 'crm.ai-referral-pipeline']) {
    const { data, coverage } = await runReport(id, params, ctx)
    assert.ok(data.contactsRead <= 25)
    assert.equal(data.provider, 'hubspot')
    const { contactsRead, contactsAnalyzed, evidence, totals } = data
    console.log({
      id,
      coverage: coverage.status,
      contactsRead,
      contactsAnalyzed,
      unknownLandingPages: evidence.unknownLandingPages,
      recordedConversionPages: evidence.recordedConversionPages,
      contactReadCappedOrIncomplete: evidence.incompleteContacts,
      dealEvidenceIncomplete: evidence.incompleteDeals,
      associatedDealCount:
        !contactsAnalyzed || evidence.incompleteDeals
          ? null
          : totals.associatedDeals,
    })
    reuse = true
  }
} catch (err) {
  console.error('Read-only check failed', err.code ?? 'UNEXPECTED')
  process.exitCode = 1
} finally {
  console.log({ readRequests: reads })
  responses.clear()
}
