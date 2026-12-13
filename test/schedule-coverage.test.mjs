import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  coverageGaps,
  LocalStore,
  runReport,
  runScheduledJob,
} from '../dist/index.js'
import { Network } from '../dist/network.js'

const project = 'store'
const site = 'https://store.example/'
const url = `${site}pricing`
const day = (n) => new Date(`2026-11-${String(n).padStart(2, '0')}T12:00:00Z`)
async function setup(t, { search = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'schedule-proof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new LocalStore(dir)
  await store.putProject({
    name: project,
    url: site,
    ...(search ? { searchConsoleSite: site } : {}),
  })
  const state = {
    verdict: 'PASS',
    lastCrawlTime: day(2).toISOString(),
    seen: [],
  }
  const ctx = {
    store,
    network: { allowPrivate: true },
    now: day(3),
    env: {},
    google: {
      accessToken: 'fixture',
      fetch: async (_, init) => {
        const { inspectionUrl } = JSON.parse(init.body)
        if (inspectionUrl) {
          state.seen.push(inspectionUrl)
          if (state.error)
            return new Response('private-provider-text', { status: 403 })
          return Response.json({
            inspectionResult: {
              indexStatusResult: {
                googleCanonical: state.googleCanonical,
                verdict: state.verdict,
                lastCrawlTime: state.lastCrawlTime,
                coverageState: 'private-provider-text',
              },
            },
          })
        }
        return Response.json({
          rows: [
            {
              keys: [url],
              clicks: 4,
              impressions: 90,
              position: 5,
              ctr: 4 / 90,
            },
          ],
        })
      },
    },
  }
  const profile = (fields) =>
    runReport('project.profile', { project, action: 'set', ...fields }, ctx)
  const daily = () => runScheduledJob(project, 'daily', ctx, runReport)
  const inspect = (id) => runReport(`index.${id}`, { site, urls: [url] }, ctx)
  return { state, ctx, profile, daily, inspect }
}
async function receiver(t) {
  const bodies = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      bodies.push(JSON.parse(body))
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return {
    bodies,
    webhookUrl: `http://127.0.0.1:${server.address().port}/hook?secret=private-hook`,
  }
}
test('index checks keep quota as a note, reject ambiguous observations and preserve the last valid comparison', async (t) => {
  const { inspect, state } = await setup(t)
  const complete = await inspect('inspect')
  assert.equal(complete.coverage.status, 'complete')
  assert.deepEqual(coverageGaps(complete.coverage), [])
  assert.match(complete.coverage.notes.join(' '), /last crawl/)
  const baseline = await inspect('changes')
  for (const verdict of ['', 'VERDICT_UNSPECIFIED', 'PARTIAL']) {
    state.verdict = verdict
    for (const id of ['inspect', 'action-plan', 'changes']) {
      const r = await inspect(id)
      assert.equal(r.coverage.status, 'unavailable')
      assert.deepEqual(r.findings, [])
      assert.equal(r.data.usable, 0)
      if (id === 'changes') assert.equal(r.data.savedAs, null)
    }
  }
  state.verdict = 'FAIL'
  state.lastCrawlTime = day(1).toISOString()
  const stale = await inspect('changes')
  assert.deepEqual(stale.findings, [])
  assert.equal(stale.data.savedAs, null)
  state.lastCrawlTime = day(3).toISOString()
  const lost = await inspect('changes')
  assert.equal(lost.data.previous, baseline.data.savedAs)
  assert.equal(lost.findings[0].code, 'index-dropped')
})
test('a daily monitor never declares success on missing targets, missing verdicts or provider failure', async (t) => {
  const { daily, profile, state } = await setup(t)
  const missing = await daily()
  assert.equal(missing.status, 'unavailable')
  assert.match(missing.steps[0].nextStep, /exact conversion/)
  await profile({ conversionPages: [{ match: '/pricing' }] })
  const good = await daily()
  assert.equal(good.status, 'complete')
  assert.equal(good.steps[0].gaps, 0)
  assert.ok(good.steps[0].notes > 0)
  state.verdict = ''
  assert.equal((await daily()).status, 'unavailable')
  state.error = true
  const failed = await daily()
  assert.equal(failed.status, 'unavailable')
  assert.doesNotMatch(
    JSON.stringify(failed),
    /private-provider-text|store\.example/,
  )
})
test('daily monitoring covers both lists in bounded batches without repeating duplicate pages', async (t) => {
  const { daily, profile, state } = await setup(t)
  await profile({
    conversionPages: Array.from({ length: 100 }, (_, i) => ({
      match: `/product/${i}`,
    })),
    highValuePages: [{ match: '/pricing' }, { match: '/product/1' }],
  })
  const result = await daily()
  assert.equal(result.status, 'complete')
  assert.equal(state.seen.length, 101)
  assert.equal(new Set(state.seen).size, 101)
  assert.equal(state.seen.at(-1), url)
  state.seen = []
  state.verdict = ''
  const missing = await daily()
  assert.equal(missing.status, 'unavailable')
  assert.equal(state.seen.length, 100)
})
test('quota failures stop inspection without erasing already observed issues or attempting a second batch', async (t) => {
  const { daily, profile, ctx, state } = await setup(t)
  await profile({
    conversionPages: Array.from({ length: 100 }, (_, i) => ({
      match: `/pricing/${i}`,
    })),
    highValuePages: [{ match: '/extra' }],
  })
  state.verdict = 'FAIL'
  const fetch = ctx.google.fetch
  let calls = 0
  ctx.google.fetch = async (url, init) => {
    if (JSON.parse(init.body).inspectionUrl && ++calls > 1)
      return new Response('rate-limited', { status: 429 })
    return fetch(url, init)
  }
  const result = await daily()
  assert.equal(result.status, 'partial')
  assert.equal(calls, 2)
  assert.equal(result.alerts.length, 1)
  assert.equal((await ctx.store.ids('issue-store-')).length, 1)
})
test('a crawl older than the verification cannot undo it or trigger a regression webhook', async (t) => {
  const { state, ctx, profile, daily } = await setup(t)
  const { webhookUrl, bodies } = await receiver(t)
  await profile({
    conversionPages: [{ match: '/pricing' }],
    webhookUrl,
    scheduledNotifications: true,
  })
  state.verdict = 'FAIL'
  await daily()
  const alert = bodies[0].alerts[0]
  assert.equal(alert.type, 'new-error')
  assert.equal(bodies[0].coverage.status, 'complete')
  await runReport(
    'issues.update',
    { project, id: alert.id, action: 'ship', date: '2026-11-03' },
    ctx,
  )
  ctx.now = day(7)
  state.lastCrawlTime = day(6).toISOString()
  state.verdict = 'PASS'
  await daily()
  const issue = () => ctx.store.read(`issue-store-${alert.id}`)
  assert.equal((await issue()).status, 'verified')
  state.verdict = 'NEUTRAL'
  ctx.now = day(9)
  state.lastCrawlTime = day(5).toISOString()
  const stale = await daily()
  assert.equal(stale.status, 'partial')
  assert.equal((await issue()).status, 'verified')
  assert.equal(bodies.length, 1)
  state.lastCrawlTime = day(8).toISOString()
  await daily()
  assert.equal((await issue()).status, 'regressed')
  assert.equal(bodies[1].alerts[0].type, 'regressed')
  assert.doesNotMatch(
    JSON.stringify(bodies),
    /private-provider-text|private-hook/,
  )
})
test('scheduled logs never echo freeform provider messages or emit an alert for unavailable evidence', async (t) => {
  const { ctx } = await setup(t)
  const body = 'private-provider-text'
  const job = await runScheduledJob(project, 'weekly', ctx, async (id) => {
    if (id === 'issues.sync') throw Error(body)
    return {
      coverage: { status: 'unavailable', reasons: [body] },
      findings: [{ code: 'fix-not-deployed', observation: body }],
      data: {
        alerts: [
          { id: 'abcdef123456', type: 'regressed', code: 'not-indexed' },
        ],
        summary: body,
        sources: [{ id: body, status: 'complete' }],
      },
    }
  })
  assert.equal(job.status, 'unavailable')
  assert.equal(job.steps[0].status, 'failed')
  assert.deepEqual(job.alerts, [])
  assert.doesNotMatch(JSON.stringify(job), /private-provider-text/)
})
test('weekly webhook carries step limits, suppresses stale rankings and avoids zero counts for an empty ledger', async (t) => {
  const { profile, ctx, state, daily } = await setup(t)
  const { bodies, webhookUrl } = await receiver(t)
  await profile({
    conversionPages: [{ match: '/pricing' }],
    webhookUrl,
    scheduledNotifications: true,
  })
  const weekly = () =>
    runScheduledJob(project, 'weekly', ctx, async (id, params, context) => {
      if (id === 'issues.sync') throw Error('private-provider-text')
      return runReport(id, params, context)
    })
  const empty = await weekly()
  assert.equal(empty.status, 'unavailable')
  assert.equal(bodies[0].coverage.status, 'unavailable')
  assert.equal(bodies[0].activity, null)
  assert.equal(bodies[0].open, null)
  state.verdict = 'FAIL'
  await daily()
  const job = await weekly()
  assert.equal(job.status, 'partial')
  const last = bodies.at(-1)
  assert.equal(last.coverage.status, 'partial')
  assert.equal(last.previous[0].status, 'failed')
  assert.equal(last.open, null)
  assert.deepEqual(last.next, [])
  assert.doesNotMatch(
    JSON.stringify([last, job]),
    /private-provider-text|private-hook|store\.example/,
  )
})
test('changing notification settings mid-run cannot send to a replacement endpoint', async (t) => {
  const { profile, ctx } = await setup(t)
  const { bodies, webhookUrl } = await receiver(t)
  await profile({ webhookUrl, scheduledNotifications: true })
  await runScheduledJob(project, 'weekly', ctx, async (id, params, context) => {
    if (id === 'issues.sync') {
      await profile({
        webhookUrl: `${webhookUrl}&replacement=1`,
        scheduledNotifications: true,
      })
      throw Error('old sync failed')
    }
    return runReport(id, params, context)
  })
  assert.deepEqual(bodies, [])
})
test('equal-sized audit samples with different URLs withhold a score delta, and failed follow-ups clear the old score', async (t) => {
  const { ctx } = await setup(t, { search: false })
  let path = '/product-a'
  t.mock.method(Network.prototype, 'get', async (u) => {
    if (!path) throw Error('site offline')
    const robots = u.endsWith('/robots.txt')
    const sitemap = u.endsWith('/sitemap.xml')
    const body = robots
      ? 'User-agent: *\nAllow: /'
      : sitemap
        ? `<urlset><url><loc>${site}</loc></url></urlset>`
        : `<html><head><title>Pricing on ${u}</title></head><body><h1>Plans</h1><a href="${path}">Plan</a></body></html>`
    return {
      url: u,
      status: 200,
      headers: {
        'content-type': robots
          ? 'text/plain'
          : sitemap
            ? 'application/xml'
            : 'text/html',
      },
      body,
      bytes: Buffer.byteLength(body),
      redirects: [],
    }
  })
  const run = (id, n) => runReport(id, { project }, { ...ctx, now: day(n) })
  await run('project.baseline', 1)
  await run('issues.sync', 2)
  assert.equal((await run('reporting.progress', 3)).data.baseline.change, 0)
  path = '/product-b'
  await run('issues.sync', 4)
  assert.equal((await run('reporting.progress', 5)).data.baseline.change, null)
  path = '/product-a'
  await run('issues.sync', 6)
  assert.equal((await run('reporting.progress', 7)).data.baseline.change, 0)
  path = null
  await run('issues.sync', 8)
  assert.equal((await run('reporting.progress', 9)).data.baseline.now, null)
})

test('canonical webhook sends only review identifiers with prior consent. Local review data remains available without network reads', async (t) => {
  const { profile, ctx, state, daily } = await setup(t)
  const { webhookUrl, bodies } = await receiver(t)
  await profile({ conversionPages: [{ match: '/pricing' }], webhookUrl })
  state.googleCanonical = `${site}original`
  await daily()
  ctx.now = day(5)
  state.lastCrawlTime = day(4).toISOString()
  state.googleCanonical = `${site}first`
  const muted = await daily()
  assert.equal(muted.alerts.length, 1)
  assert.equal(bodies.length, 0)
  await profile({ scheduledNotifications: true })
  ctx.now = day(7)
  state.lastCrawlTime = day(6).toISOString()
  state.googleCanonical = `${site}second?token=private`
  const changed = await daily()
  assert.equal(changed.alerts.length, 1)
  assert.equal(bodies.length, 1)
  assert.deepEqual(bodies[0].alerts, [])
  const [review] = bodies[0].canonicalReviews
  assert.deepEqual(Object.keys(review).sort(), ['code', 'id'])
  assert.equal(review.code, 'google-canonical-changed')
  assert.match(changed.alerts[0], new RegExp(review.id))
  assert.doesNotMatch(
    JSON.stringify(bodies),
    /private|pricing|example|original|second/,
  )
  await daily()
  assert.equal(bodies.length, 1)
  const list = (extra = {}) =>
    runReport(
      'issues.list',
      { project, canonicalReviews: true, ...extra },
      { store: ctx.store, env: {} },
    )
  const history = await list({ format: 'csv', limit: 1 })
  assert.equal(history.coverage.status, 'partial')
  assert.equal(history.data.total, 2)
  assert.equal(history.data.reviews[0].id, review.id)
  assert.match(history.data.rendered, /before,after,previousCrawl/)
  assert.doesNotMatch(JSON.stringify(history), /private|token=/)
  assert.match((await list({ format: 'markdown' })).data.rendered, /original/)
  await assert.rejects(list({ status: ['open'] }), /Omit status/)
  assert.equal(state.seen.length, 4)
})

test('manual sync leaves daily baselines alone unless explicitly enabled and stale verdicts never undo newer incomplete selections', async (t) => {
  const { profile, ctx, state, daily } = await setup(t)
  await profile({ conversionPages: [{ match: '/pricing' }] })
  state.googleCanonical = url
  const sync = (extra = {}) =>
    runReport(
      'issues.sync',
      { project, sources: ['index.inspect'], ...extra },
      ctx,
    )
  assert.equal((await sync()).data.canonicalWatch, undefined)
  assert.equal(
    (await sync({ watchCanonicals: true })).data.canonicalWatch.baselines,
    1,
  )
  ctx.now = day(7)
  state.lastCrawlTime = day(6).toISOString()
  state.googleCanonical = ''
  assert.equal((await daily()).status, 'partial')
  state.verdict = 'NEUTRAL'
  state.lastCrawlTime = day(4).toISOString()
  const stale = await sync({ watchCanonicals: true })
  assert.equal(stale.data.canonicalWatch.stale, 1)
  assert.deepEqual(stale.data.alerts, [])
  assert.equal((await runReport('issues.list', { project }, ctx)).data.total, 0)
  state.googleCanonical = `${site}new`
  state.verdict = 'PASS'
  state.lastCrawlTime = day(6).toISOString()
  const later = await sync({ watchCanonicals: true })
  assert.equal(later.findings[0].severity, 'review')
  assert.equal(later.findings[0].code, 'google-canonical-changed')
  assert.equal(
    later.data.canonicalWatch.reviews[0].previousCrawl,
    day(2).toISOString(),
  )
  assert.equal(
    later.data.canonicalWatch.reviews[0].currentCrawl,
    day(6).toISOString(),
  )
  await assert.rejects(
    sync({ sources: ['site.seo-audit'], watchCanonicals: true }),
    /index.inspect/,
  )
})
