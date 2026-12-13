import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { configureConversions, LocalStore, runReport } from '../dist/index.js'

const project = 'acme'
const row = (dimensions, count) => ({
  dimensionValues: dimensions.map((value) => ({ value })),
  metricValues: [{ value: String(count) }, { value: '0' }],
})
async function context(t) {
  const store = new LocalStore(await mkdtemp(join(tmpdir(), 'gwg-setup-')))
  t.after(() => rm(store.root, { recursive: true, force: true }))
  await store.putProject({
    name: project,
    url: 'https://example.com/',
    analyticsProperty: '123',
    searchConsoleSite: 'sc-domain:example.com',
  })
  const google = {
    accessToken: 'fixture',
    fetch: async (_url, options) => {
      const req = JSON.parse(options.body)
      const filter = req.dimensionFilter?.filter?.stringFilter
      return Response.json({
        rows: filter
          ? filter.value === 'book_demo'
            ? [row(['/pricing', 'google', 'Organic Search'], 12)]
            : []
          : [row(['page_view'], 520), row(['book_demo'], 12)],
      })
    },
  }
  return { store, google, now: new Date('2026-12-13T12:00:00Z') }
}
test('ask which business event, show counts and save only after consent', async (t) => {
  const ctx = await context(t)
  const discovery = await configureConversions({ project }, ctx)
  assert.equal(discovery.saved, false)
  assert.equal(discovery.events[0].name, 'page_view')
  const preview = await configureConversions(
    { project, eventName: 'book_demo' },
    ctx,
  )
  assert.equal(preview.saved, false)
  assert.equal(preview.totals.count, 12)
  const messages = []
  const responses = ['2', 'Meeting booked', 'yes']
  const result = await configureConversions(
    {
      project,
      ask: async (q) => {
        messages.push(q)
        return responses.shift()
      },
    },
    ctx,
  )
  assert.match(messages[0], /Which event/)
  assert.match(messages[1], /12 occurrences/)
  assert.match(messages[2], /Meeting booked/)
  assert.equal(result.currentEvent, 'book_demo')
  assert.equal(result.saved, true)
  const p = await ctx.store.project(project)
  assert.equal(p.conversionLabel, 'Meeting booked')
  assert.equal(p.searchConsoleSite, 'sc-domain:example.com')
  const usage = await runReport('analytics.conversions', { project }, ctx)
  assert.equal(usage.data.selectionSource, 'project')
  assert.equal(usage.data.eventName, 'book_demo')
  assert.equal(usage.data.totals.keyEvents, 0)
  const cancel = await configureConversions(
    { project, ask: async () => '' },
    ctx,
  )
  assert.equal(cancel.saved, false)
  const missing = await configureConversions(
    { project, eventName: 'missing_event', confirm: true },
    ctx,
  )
  assert.equal(missing.saved, false)
  assert.deepEqual(await ctx.store.project(project), p)
  await configureConversions({ project, clear: true, confirm: true }, ctx)
  assert.equal((await ctx.store.project(project)).conversionEvent, undefined)
})
test('no automatic choice, URL, email or cross-property save through the CLI or MCP', async (t) => {
  const ctx = await context(t)
  await assert.rejects(configureConversions({ project, confirm: true }, ctx), {
    code: 'INVALID_INPUT',
  })
  for (const label of [
    'example@example.com',
    'https://sensitive.example',
    'www.example.com',
  ]) {
    await assert.rejects(
      configureConversions(
        { project, eventName: 'book_demo', label, confirm: true },
        ctx,
      ),
      { code: 'INVALID_INPUT' },
    )
    await assert.rejects(
      runReport(
        'analytics.conversions',
        {
          project,
          eventName: 'book_demo',
          conversionLabel: label,
          remember: true,
        },
        ctx,
      ),
      { code: 'INVALID_INPUT' },
    )
  }
  assert.equal((await ctx.store.project(project)).conversionEvent, undefined)
})

test('a partial preview explains channel evidence and warns about a browsing event before saving', async (t) => {
  const ctx = await context(t)
  const questions = []
  const answers = ['', 'no']
  ctx.google.fetch = async () =>
    Response.json({ rows: [row(['/pricing', 'newsletter', 'Email'], 18)] })
  const p = await configureConversions(
    {
      project,
      eventName: 'page_view',
      ask: async (q) => {
        questions.push(q)
        return answers.shift()
      },
    },
    ctx,
  )
  assert.equal(p.countScope, 'returned-rows')
  assert.equal(p.organicOccurrences, null)
  assert.match(
    questions[0],
    /18 occurrences.*limited.*Organic Search.*unknown.*browsing/,
  )
  assert.equal(p.saved, false)
  assert.equal((await ctx.store.project(project)).conversionEvent, undefined)
})

test('empty GA4 discovery offers exact-name recovery, requires positive evidence and asks before saving', async (t) => {
  const ctx = await context(t)
  const fetch = ctx.google.fetch
  let reads = 0
  ctx.google.fetch = async (...args) => {
    reads++
    return JSON.parse(args[1].body).dimensionFilter
      ? fetch(...args)
      : Response.json({ rowCount: 0, rows: [] })
  }
  const prompts = []
  const answers = ['book_demo', 'Booking confirmed', 'yes']
  const ask = async (question) => {
    prompts.push(question)
    return answers.shift() ?? ''
  }
  const saved = await configureConversions({ project, ask }, ctx)
  assert.equal(saved.saved, true)
  assert.equal(saved.currentEvent, 'book_demo')
  assert.match(prompts[0], /no recent event names/)
  assert.match(prompts[1], /12 occurrences/)
  assert.match(prompts[2], /Booking confirmed/)
  assert.equal(reads, 2)
  answers.push('missing_event')
  const missing = await configureConversions({ project, ask }, ctx)
  assert.equal(missing.saved, false)
  assert.equal(missing.currentEvent, 'book_demo')
  const declined = await configureConversions({ project, ask }, ctx)
  assert.equal(declined.saved, false)
  assert.equal(reads, 5)
  assert.equal(
    (await ctx.store.project(project)).conversionLabel,
    'Booking confirmed',
  )
})
