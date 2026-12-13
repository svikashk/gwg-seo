import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  describeReport,
  modelSeoInvestment,
  renderReport,
  runReport,
} from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const id = 'reporting.investment'
const plan = {
  name: 'Launch',
  visits: 1000,
  ramp: 2,
  visitToLead: 2,
  leadToOpp: 25,
  winRate: 20,
  dealSize: 10000,
  cycle: 1,
  monthlyCost: 4000,
  setupCost: 6000,
  margin: 75,
}
const pilot = {
  ...plan,
  name: 'Pilot',
  visits: 400,
  monthlyCost: 1500,
  setupCost: 1000,
}
const input = {
  months: 6,
  conversion: 'Confirmed demo request',
  currency: 'USD',
  plans: [plan, pilot],
}
const context = { env: {}, fetch: () => assert.fail('No provider reads') }
const run = (params = input) => runReport(id, params, context)
test('plan alternatives use common scope, delayed cohorts, setup once and sensitivity independent of headline ROI', async () => {
  const r = await run({ ...input, includeMonthly: true })
  const {
    rows: [a, b],
    monthly,
    highestPositiveContribution,
  } = r.data
  assert.deepEqual(
    [
      a.pipelineCreated,
      a.wonValue,
      a.expectedValueAfterWindow,
      a.totalCost,
      a.contribution,
      a.paybackMonth,
    ],
    [275000, 45000, 10000, 30000, 3750, 5],
  )
  assert.deepEqual(
    [
      a.breakEvenVisits,
      a.monthlyCostCeiling,
      a.downsideContribution,
      a.roiFraction,
    ],
    [889, 4625, -4687.5, 0.125],
  )
  assert.equal(a.breakEvenWinRateFraction, 30000 / 168750)
  assert.equal(b.contribution, 3500)
  assert.equal(b.downsideContribution, 125)
  assert.equal(b.roiFraction, 0.35)
  assert.deepEqual(highestPositiveContribution, {
    base: ['Launch'],
    downside: ['Pilot'],
  })
  assert.equal(monthly.length, 12)
  assert.equal(monthly[0].cost, 10000)
  assert.equal(monthly[1].cost, 4000)
  assert.equal(monthly[5].cumProfit, 3750)
  assert.equal((await run()).data.monthly, undefined)
  for (const f of ['html', 'json', 'markdown', 'csv'])
    assert.match(renderReport(r, f), /downsideContribution/)
  assert.match(renderReport(r, 'csv'), /,-4687[.]5,/)
})
test('break-even recomputes at the threshold and stays undefined without mature volume', async () => {
  const calc = (overrides) =>
    modelSeoInvestment({ ...plan, months: 6, ...overrides })
  const n = calc({}).breakEven.fullRampVisits
  assert.ok(calc({ visits: n - 1 }).contribution < 0)
  assert.ok(calc({ visits: n }).contribution >= 0)
  assert.equal(calc({ cycle: 6 }).pipelineAfterHorizon, 55000)
  for (const extra of [{ cycle: 6 }, { margin: 0 }, { leadToOpp: 0 }]) {
    const r = calc(extra)
    assert.equal(r.breakEven.fullRampVisits, null)
    assert.equal(r.breakEven.possibleByWinRate, false)
    assert.equal(r.payback, null)
    assert.equal(r.roi, -1)
  }
  assert.equal(calc({ winRate: 0 }).breakEven.possibleByWinRate, true)
  assert.equal(calc({ monthlyCost: 0, setupCost: 0 }).roi, null)
  assert.equal(calc({ setupCost: 35000 }).breakEven.monthlyCostCeiling, null)
  assert.equal(calc({ setupCost: 9750 }).contribution, 0)
  assert.equal(calc({ setupCost: 9750 }).payback, 6)
  const ties = await run({
    ...input,
    plans: [plan, { ...plan, name: 'Equal' }],
  })
  assert.deepEqual(ties.data.highestPositiveContribution, {
    base: ['Launch', 'Equal'],
    downside: [],
  })
})
test('rejects undefined assumptions, ambiguous names, incompatible units and invalid inputs', async () => {
  assert.deepEqual(describeReport(id).requires, [])
  for (const params of [
    { conversion: ' ' },
    { months: 0 },
    { currency: '$' },
    { plans: [plan, { ...pilot, name: 'LAUNCH' }] },
    { plans: [] },
    { plans: [{ ...plan, winRate: 101 }] },
    { plans: [{ ...plan, monthlyCost: null }] },
    { plans: [{ ...plan, setupCost: undefined }] },
  ])
    await assert.rejects(run({ ...input, ...params }), {
      code: 'INVALID_INPUT',
    })
  for (const extra of [
    { visits: 0 },
    { cycle: 0.1 },
    { margin: -1 },
    { monthlyCost: NaN },
    { visits: 1e12, dealSize: 1e12 },
  ])
    assert.throws(
      () => modelSeoInvestment({ ...plan, months: 6, ...extra }),
      RangeError,
    )
})
test('packaged scenario agrees across CLI stdin, local MCP and Node', async () => {
  const params = JSON.parse(
    readFileSync(new URL('../docs/investment.md', import.meta.url), 'utf8')
      .split('```json')[1]
      .split('```')[0],
  )
  assert.deepEqual(params, input)
  const expected = (await run()).data
  const cli = spawnSync(
    process.execPath,
    ['dist/cli.js', 'reports', 'run', id, '--params-stdin'],
    {
      encoding: 'utf8',
      input: JSON.stringify(params),
      env: { ...process.env, GWG_SEO_TELEMETRY: '0' },
    },
  )
  assert.equal(cli.status, 0, cli.stderr)
  assert.deepEqual(JSON.parse(cli.stdout).data, expected)
  const server = createMcpServer(context),
    client = new Client({ name: 'planning-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  try {
    await server.connect(a)
    await client.connect(b)
    const result = await client.callTool({
      name: 'seo_run',
      arguments: { id, params },
    })
    assert.deepEqual(JSON.parse(result.content[0].text).data, expected)
  } finally {
    await client.close()
    await server.close()
  }
})

test('equal positive funnels stay tied across both traffic scenarios and a real difference survives', async () => {
  const a = {
    ...plan,
    ramp: 0,
    cycle: 0,
    margin: 100,
    winRate: 100,
    dealSize: 100,
    monthlyCost: 1,
    setupCost: 0,
    visitToLead: 0.1,
    leadToOpp: 30,
  }
  const b = { ...a, name: 'Alternate', visitToLead: 0.3, leadToOpp: 10 }
  const compare = async (plans) =>
    (await run({ ...input, months: 1, plans })).data
  for (const plans of [
    [a, b],
    [b, a],
  ]) {
    const r = await compare(plans)
    const names = plans.map((p) => p.name)
    assert.deepEqual(r.highestPositiveContribution, {
      base: names,
      downside: names,
    })
    assert.match(r.nextCheck, /tie/)
  }
  const r = await compare([a, { ...b, monthlyCost: 1.01 }])
  assert.deepEqual(r.highestPositiveContribution, {
    base: [a.name],
    downside: [a.name],
  })
})

test('theoretical demand beyond model limits is distinguished from a usable target', async () => {
  const terms = {
    ...plan,
    visits: 1000,
    ramp: 0,
    cycle: 0,
    visitToLead: 0.1,
    leadToOpp: 0.1,
    winRate: 0.1,
    margin: 10,
    dealSize: 100,
    monthlyCost: 10000,
    setupCost: 10000,
  }
  const r = await run({
    ...input,
    months: 1,
    plans: [
      terms,
      { ...terms, name: 'None', margin: 0 },
      { ...terms, name: 'Within', dealSize: 1000 },
    ],
  })
  assert.equal(r.data.rows[0].breakEvenVisits, 2e12)
  assert.deepEqual(
    r.data.rows.map((x) => x.breakEvenVisitsWithinInputLimits),
    [false, null, true],
  )
})
