import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { issueId, LocalStore, runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'
import { reports } from '../dist/reports/site-audit.js'

const origin = 'https://example.test'
const start = `${origin}/`
const a = `${origin}/guide,one`
const b = `${origin}/guide-two`
const description =
  'A clear and sufficiently long description about this page for our test site.'
const idFor = (code) => issueId('site.seo-audit', code, start)

async function projectFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-outcomes-proof-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new LocalStore(dir)
  const project = 'scope'
  await store.putProject({ name: project, url: start })
  const run = (id, params = {}, day = '01') =>
    runReport(
      id,
      { project, ...params },
      { store, env: {}, now: new Date(`2026-11-${day}T12:00:00Z`) },
    )
  return {
    store,
    run,
    sync: (day = '01') => run('issues.sync', {}, day),
    issue: (id) => store.read(`issue-${project}-${id}`),
    ship: (id) => run('issues.update', { action: 'ship', id }),
    outcomes: (id, day = '11') =>
      run('issues.outcomes', { ids: [id] }, day).then((r) => r.data.issues[0]),
  }
}

// Run the actual crawler and audit against in-memory responses, including
// an address with punctuation that the old observation parser would cut off.
function offlineSite(t) {
  const site = {
    links: [a],
    missing: [a],
    failed: [],
    extra: {},
    robots: 200,
    sitemap: 200,
  }
  t.mock.method(Network.prototype, 'get', async (url) => {
    const path = new URL(url).pathname
    if (site.failed.includes(url)) throw Error('offline')
    let status = 200,
      body,
      type = 'text/html'
    if (path === '/robots.txt') {
      type = 'text/plain'
      status = site.robots
      body = 'User-agent: *\nAllow: /'
    } else if (path === '/sitemap.xml') {
      type = 'application/xml'
      status = site.sitemap
      body = `<urlset><url><loc>${start}</loc></url></urlset>`
    } else {
      const desc = site.missing.includes(url)
        ? ''
        : `<meta name="description" content="${description}">`
      const links =
        url === start
          ? site.links.map((href) => `<a href="${href}">Read</a>`).join('')
          : ''
      body = `<html lang="en"><head><title>Original example page ${path}</title>${desc}</head><body><h1>Guide</h1>${links}${site.extra[url] ?? ''}</body></html>`
    }
    return {
      url,
      status,
      headers: { 'content-type': type },
      body,
      bytes: Buffer.byteLength(body),
      redirects: [],
    }
  })
  return site
}

test('a changing audit sample cannot forget an earlier affected URL or close a partially checked issue', async (t) => {
  const p = await projectFixture(t)
  const site = offlineSite(t)
  const id = idFor('audit-descriptions')
  await p.sync()
  assert.deepEqual((await p.issue(id)).urls, [a])
  site.links = [b]
  site.missing = [b]
  await p.sync('02')
  assert.deepEqual((await p.issue(id)).urls, [a, b])
  site.missing = []
  const smaller = await p.sync('03')
  assert(!smaller.data.changes.resolved.includes(id))
  assert.equal((await p.issue(id)).status, 'open')
  site.links = [a, b]
  const complete = await p.sync('04')
  assert(complete.data.changes.resolved.includes(id))
})

test('different pages cannot redefine the shipped cohort or create false regression alerts', async (t) => {
  const p = await projectFixture(t)
  const site = offlineSite(t)
  const id = idFor('audit-descriptions')
  await p.sync()
  await p.ship(id)
  site.links = [a, b]
  site.missing = [b]
  const other = await p.sync('02')
  assert.deepEqual(other.data.outsideShipment, [
    { id, code: 'audit-descriptions', urls: [b] },
  ])
  assert(!other.data.changes.stillObserved.includes(id))
  assert.deepEqual((await p.issue(id)).urls, [a])
  const pending = await p.outcomes(id)
  assert.equal(pending.newCheckpoints[0].deployment.status, 'not-checked')
  site.missing = []
  const verified = await p.outcomes(id, '12')
  assert.equal(verified.status, 'verified')
  site.missing = [b]
  const unrelated = await p.sync('13')
  assert(!unrelated.data.changes.regressed.includes(id))
  assert(!unrelated.data.alerts.some((alert) => alert.id === id))
  assert.equal((await p.issue(id)).status, 'verified')
  site.missing = [a, b]
  const back = await p.sync('14')
  assert(back.data.changes.regressed.includes(id))
  assert.deepEqual((await p.issue(id)).urls, [a])
})

test('failed requests and truncated responses leave a passing audit pending until a clean recheck', async (t) => {
  const p = await projectFixture(t)
  const site = offlineSite(t)
  const id = idFor('audit-descriptions')
  await p.sync()
  await p.ship(id)
  site.links = [a, b]
  site.missing = []
  site.failed = [b]
  const failed = await p.sync('02')
  assert(!failed.data.changes.verified.includes(id))
  assert.match(
    failed.coverage.reasons.join(' '),
    /failed, unusable or truncated/,
  )
  assert.equal((await p.outcomes(id)).newCheckpoints[0].retry, true)
  site.failed = []
  site.extra[a] = `<p>${'x'.repeat(201000)}</p>`
  const truncated = await p.sync('12')
  assert(!truncated.data.changes.verified.includes(id))
  const pending = await p.outcomes(id, '12')
  assert.equal(pending.newCheckpoints[0].deployment.status, 'not-checked')
  assert.equal(pending.status, 'shipped')
  site.extra = {}
  assert.equal((await p.outcomes(id, '13')).status, 'verified')
  assert.equal((await p.issue(id)).checkpoints.length, 1)
})

test('an aggregate pass on other images and JSON-LD cannot verify removed evidence on the affected page', async (t) => {
  const p = await projectFixture(t)
  const site = offlineSite(t)
  const image = idFor('audit-image-alt')
  const schema = idFor('audit-schema-valid')
  const valid =
    '<img alt="Map" src="/map.jpg"><script type="application/ld+json">{"@type":"Organization"}</script>'
  site.extra[start] = valid
  site.extra[a] =
    '<img src="/sun.jpg"><script type="application/ld+json">{</script>'
  await p.sync()
  for (const id of [image, schema]) {
    assert.deepEqual((await p.issue(id)).urls, [a])
    await p.ship(id)
  }
  site.extra[a] = ''
  const without = await p.sync('03')
  for (const id of [image, schema]) {
    assert(!without.data.changes.verified.includes(id))
    assert.equal(
      (await p.outcomes(id)).newCheckpoints[0].deployment.status,
      'not-checked',
    )
  }
  site.extra[a] = valid
  const pass = await p.sync('12')
  for (const id of [image, schema])
    assert(pass.data.changes.verified.includes(id))
})

test('unobserved sitemap and indexing directives cannot prove a shipped fix', async (t) => {
  const p = await projectFixture(t)
  const site = offlineSite(t)
  const sitemap = idFor('audit-sitemap')
  const indexing = idFor('audit-start-indexable')
  site.sitemap = 404
  site.extra[start] = '<meta name="robots" content="noindex">'
  await p.sync()
  await p.ship(sitemap)
  await p.ship(indexing)
  site.sitemap = 503
  site.extra[start] = '<meta name="robots" content="index">'.repeat(150)
  let r = await p.sync('02')
  for (const id of [sitemap, indexing]) {
    assert(!r.data.changes.verified.includes(id))
    assert.equal(
      (await p.outcomes(id)).newCheckpoints[0].deployment.status,
      'not-checked',
    )
  }
  site.extra[start] =
    `<meta name="robots" content="${'index,'.repeat(130)}noindex">`
  site.sitemap = 200
  r = await p.sync('12')
  assert(!r.data.changes.verified.includes(indexing))
  site.extra = {}
  const complete = await p.sync('13')
  assert(complete.data.changes.verified.includes(indexing))
  assert.equal((await p.issue(sitemap)).status, 'verified')
})

test('skipped checks and structured residual failures override an optimistic aggregate grade', async (t) => {
  const p = await projectFixture(t)
  const id = idFor('audit-descriptions')
  const check = {
    id: 'descriptions',
    status: 'fail',
    evidence: 'One missing description.',
    affectedUrls: [a],
  }
  const finding = {
    code: 'audit-descriptions',
    severity: 'error',
    url: start,
    observation: 'One missing description.',
    verify: 'Review page.',
  }
  const audit = {
    schemaVersion: 1,
    id: 'site.seo-audit',
    generatedAt: '2026-11-01T12:00:00Z',
    coverage: { status: 'partial', reasons: ['Sample'] },
    findings: [finding],
    data: {
      url: start,
      score: 95,
      checks: [check],
      pages: [start, a].map((url) => ({ url, status: 200, truncated: [] })),
      sample: {
        attempted: 2,
        returned: 2,
        usable: 2,
        failures: 0,
        truncated: 0,
        limit: 10,
      },
      failures: [],
    },
  }
  t.mock.method(
    reports.find((r) => r.id === 'site.seo-audit'),
    'run',
    async () => structuredClone(audit),
  )
  await p.sync()
  await p.ship(id)
  audit.findings = []
  for (const status of ['skip', 'pass']) {
    check.status = status
    check.evidence = 'Aggregate result.'
    const sync = await p.sync('02')
    assert(!sync.data.changes.verified.includes(id))
    const cp = (await p.outcomes(id)).newCheckpoints[0]
    assert.equal(cp.deployment.status, 'not-checked')
    assert.equal(cp.retry, true)
  }
  check.affectedUrls = []
  assert.equal((await p.outcomes(id, '12')).status, 'verified')
})

test('a saved inspection cannot verify index status without a fresh property inspection', async (t) => {
  const p = await projectFixture(t)
  const id = issueId('index.inspect', 'not-indexed', a)
  await p.store.write('snapshot-inspection', {
    id: 'index.inspect',
    schemaVersion: 1,
    generatedAt: '2026-10-30T12:00:00Z',
    coverage: { status: 'complete', reasons: [] },
    data: { results: [{ url: a, verdict: 'FAIL' }] },
    findings: [
      {
        code: 'not-indexed',
        url: a,
        severity: 'error',
        observation: 'Page not indexed.',
        verify: 'Inspect the URL.',
      },
    ],
  })
  const initial = await p.run('issues.sync', {
    sources: ['index.inspect'],
    snapshots: ['snapshot-inspection'],
  })
  assert(initial.data.changes.opened.includes(id))
  await p.ship(id)
  const result = await p.outcomes(id)
  assert.equal(result.status, 'shipped')
  const cp = result.newCheckpoints[0]
  assert.equal(cp.deployment.status, 'not-checked')
  assert.match(cp.deployment.detail, /No Search Console property/)
  assert.equal(cp.retry, true)
})
