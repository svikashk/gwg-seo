import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parse } from 'csv-parse/sync'
import {
  briefReport,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'
import { today } from '../dist/priority-setup.js'

const project = 'store'
const origin = 'https://store.example'
const dates = { startDate: '2026-11-13', endDate: '2026-12-10' }
const rule = { industries: ['Software'], qualifiedStage: 'sql' }
const people = [
  ['guide', 'Software', 'lead'],
  ['guide', 'Retail', 'sql'],
  ['pricing', 'SOFTWARE', 'opportunity'],
  ['pricing', 'Software', 'customer'],
  ['demo', undefined, 'sql'],
]
const contacts = people.map(([page, industry, stage], i) => ({
  id: String(600 + i),
  createdAt: '2026-11-15T10:00:00Z',
  landingPage: `${origin}/${page}`,
  source: 'ORGANIC_SEARCH',
  industry,
  stage,
  dealIds: [],
}))
async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'gwg-icp-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const store = new LocalStore(home)
  await store.putProject({ name: project, url: origin })
  for (const [id, clicks] of [
    ['guide', 120],
    ['demo', 110],
    ['pricing', 100],
  ]) {
    await store.write(`issue-store-${id}`, {
      id,
      project,
      source: 'site.seo-audit',
      code: 'audit-title',
      family: 'snippet',
      severity: 'review',
      status: 'open',
      deterministic: true,
      urls: [`${origin}/${id}`],
      change: 'Check the page',
      verification: 'Read the title',
      traffic: { clicks, impressions: 1700, ...dates },
      history: [],
      checkpoints: [],
      evidence: { observation: 'Example title', metrics: {} },
    })
  }
  const ctx = {
    store,
    now: new Date('2026-12-13T10:00:00Z'),
    env: {},
    fetch: async () => assert.fail('Unexpected network call'),
  }
  const params = {
    ...dates,
    organicOnly: true,
    offline: { contacts, deals: [], complete: true },
  }
  const report = await runReport(
    'crm.organic-pipeline',
    { ...params, icpIndustries: rule.industries, qualifiedStage: 'sql' },
    ctx,
  )
  const snapshot = await store.save(report)
  const set = (customerFit) =>
    runReport('project.profile', { project, action: 'set', customerFit }, ctx)
  const configure = async (...answers) => {
    const prompts = []
    const result = await today(project, ctx, async (q) => {
      prompts.push(q)
      const reply = answers.shift()
      assert.ok(reply !== undefined, `Unexpected question ${q}`)
      return typeof reply === 'function' ? reply() : reply
    })
    assert.equal(answers.length, 0)
    return { result, prompts }
  }
  return { ctx, set, configure, snapshot, store, params }
}
test('daily setup asks for exact industries and minimum reached stage and only saves an approved rule', async (t) => {
  const { configure, snapshot, store } = await setup(t)
  for (const replies of [
    ['6', ''],
    ['6', 'Software', ''],
    ['6', 'Unknown', 'sql'],
    ['6', 'Software', 'sql', 'no'],
  ]) {
    const { result } = await configure(...replies)
    assert.equal(result.data.today.id, 'guide')
    assert.equal(await store.read('profile-store'), undefined)
  }
  const { result, prompts } = await configure(
    '6',
    ' Software, SOFTWARE',
    'SQL',
    'yes',
    snapshot,
    'yes',
  )
  assert.equal(prompts.length, 6)
  assert.match(prompts[0], /target industries/)
  assert.match(prompts[1], /industry values/)
  assert.match(prompts[2], /stage/)
  assert.match(prompts[3], /save.*software.*sql/i)
  assert.match(prompts[4], /customerFitProject/)
  assert.match(prompts[4], /2026-11-13 through 2026-12-10/)
  assert.match(prompts[5], /2026-11-13 through 2026-12-10/)
  assert.deepEqual((await store.read('profile-store')).customerFit, {
    industries: ['software'],
    qualifiedStage: 'sql',
  })
  assert.equal(result.data.today.id, 'pricing')
  assert.equal(result.data.commercial.uniqueObserved, 2)
  assert.equal(result.data.commercial.excluded.fit, 1)
  assert.equal(result.data.alternates[0].id, 'demo')
  const declined = await configure('6', snapshot, '')
  assert.equal(declined.result.data.commercial, undefined)
  assert.equal(declined.result.data.today.id, 'guide')
  assert.deepEqual(await store.ids('snapshot-'), [snapshot])
})
test('a changed selection or project during review cannot authorize the original industry weighting', async (t) => {
  const { configure, store, snapshot, set } = await setup(t)
  const changed = await configure('6', 'Software', 'sql', async () => {
    await store.putProject({ name: project, url: 'https://other.example' })
    return 'yes'
  })
  assert.equal(changed.result.data.commercial, undefined)
  assert.equal(await store.read('profile-store'), undefined)
  await store.putProject({ name: project, url: origin })
  await set(rule)
  const reviewed = await configure('6', snapshot, async () => {
    await set(null)
    return 'yes'
  })
  assert.equal(reviewed.result.data.today.id, 'guide')
  assert.equal(reviewed.result.data.commercial, undefined)
  assert.match(reviewed.result.data.summary, /changed/)
})
test('HubSpot-shaped read requests industry only on opt-in and local MCP, Node and CSV preserve fit evidence', async (t) => {
  const { store, set, ctx } = await setup(t)
  await set(rule)
  const requests = []
  const scopes = []
  const fetch = async (url, init) => {
    const path = new URL(url).pathname
    requests.push(path)
    const body = JSON.parse(init.body)
    if (path === '/crm/v3/objects/contacts/search') {
      const include = body.properties.includes('industry')
      scopes.push(include)
      return Response.json({
        total: contacts.length,
        results: contacts.map((c) => ({
          id: c.id,
          properties: {
            createdate: c.createdAt,
            hs_analytics_source: c.source,
            hs_analytics_first_url: c.landingPage,
            lifecyclestage: c.stage === 'sql' ? 'salesqualifiedlead' : c.stage,
            ...(include ? { industry: c.industry } : {}),
          },
        })),
      })
    }
    assert.equal(path, '/crm/v4/associations/contacts/deals/batch/read')
    return Response.json({
      status: 'COMPLETE',
      results: body.inputs.map(({ id }) => ({ from: { id }, to: [] })),
    })
  }
  const read = (input) =>
    runReport(
      'crm.organic-pipeline',
      { ...dates, organicOnly: true, ...input },
      { ...ctx, fetch, env: { HUBSPOT_ACCESS_TOKEN: 'pat-fake-key' } },
    )
  await assert.rejects(
    read({ customerFitProject: project, qualifiedStage: 'mql' }),
  )
  assert.equal(requests.length, 0)
  const unfiltered = await read({})
  assert.equal(unfiltered.data.customerFit, undefined)
  const data = await read({ customerFitProject: project })
  assert.deepEqual(scopes, [false, true])
  assert.equal(data.data.totals.qualifiedIcp, 2)
  assert.equal(data.data.totals.qualifiedIcpUnknown, 1)
  const table = parse(renderReport(data, 'csv'), { columns: true })
  assert.equal(table.length, 3)
  assert.equal(table.find((row) => row.path === '/pricing').qualifiedIcp, '2')
  assert.equal(table.find((row) => row.path === '/guide').qualifiedIcp, '0')
  assert.equal(
    table.find((row) => row.path === '/demo').qualifiedIcpUnknown,
    '1',
  )
  assert.ok(
    table.every(
      (row) => row.fitFingerprint === data.data.customerFit.fingerprint,
    ),
  )
  for (const format of ['markdown', 'html', 'csv']) {
    const rendered = renderReport(data, format)
    assert.match(rendered, /qualifiedIcpUnknown/i)
    assert.doesNotMatch(rendered, /retail|software|pat-fake/i)
  }
  const snapshot = await store.save(data)
  const params = { project, commercial: { metric: 'qualified-icp', snapshot } }
  const next = await runReport('issues.next', params, ctx)
  for (const value of [data, next, briefReport(next)])
    assert.doesNotMatch(JSON.stringify(value), /pat-fake|retail|software/i)
  for (const r of [
    next,
    await runReport('issues.next', { ...params, format: 'csv' }, ctx),
  ]) {
    const rows = parse(renderReport(r, 'csv'), { columns: true })
    assert.deepEqual(
      rows.map((x) => x.countOnce),
      ['2', '', '0'],
    )
    assert.ok(
      rows.every(
        (x) =>
          x.qualifiedStage === 'sql' &&
          x.industryCount === '1' &&
          x.fitFingerprint === data.data.customerFit.fingerprint,
      ),
    )
  }
  const server = createMcpServer(ctx)
  const client = new Client({ name: 'local-fit', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([client.connect(a), server.connect(b)])
  try {
    for (const view of ['brief', 'full']) {
      const res = await client.callTool({
        name: 'seo_run',
        arguments: { id: 'issues.next', params, view },
      })
      assert.ok(!res.isError)
      const out = JSON.parse(res.content[0].text)
      const c =
        view === 'brief'
          ? out.evidence.find((e) => e.ref === '/data/commercial')?.value
          : out.data.commercial
      assert.deepEqual(c, next.data.commercial)
      assert.doesNotMatch(res.content[0].text, /Software|retail|pat-fake/i)
    }
  } finally {
    await client.close()
    await server.close()
  }
})
