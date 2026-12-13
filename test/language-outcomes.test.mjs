import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { LocalStore, renderReport, runReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

// The ledger uses a simulated ship date and the usual three-day reporting lag.
// The HTTP server, crawl files and saved reports are real and fixture-local.
const at = (day, hour = 12) => new Date(Date.UTC(2026, 3, 1 + day, hour))
const project = 'shop'
const label = (language, url) =>
  `<link rel="alternate" hreflang="${language}" href="${url}">`

async function fixture(
  t,
  { multiple = false, sitemap = false, wrongLabel = false } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-language-ledger-'))
  const store = new LocalStore(root)
  const url = (path) => new URL(path, start).href
  let version = {}
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    const path = req.url
    if (path === '/robots.txt') return res.end('User-agent: *\nAllow: /')
    const locale = version.own ?? 'en'
    const targets = multiple ? { 'fr-ca': '/fr/', de: '/de/' } : {}
    const original = { [locale]: '/', fr: '/fr/', ...targets, 'x-default': '/' }
    const declarations = (source, back) => {
      if (source === '/fr/')
        return {
          fr: '/fr/',
          'x-default': '/fr/',
          ...(back ? { [back]: '/' } : {}),
        }
      if (source === '/de/') return { de: '/de/' }
      return { ...original }
    }
    if (path === '/sitemap.xml') {
      res.setHeader('Content-Type', 'application/xml')
      const body = ['/', '/fr/', ...(multiple ? ['/de/'] : [])]
        .map((loc) => {
          const links = Object.entries(declarations(loc, version.mapBack))
            .map(
              ([lang, target]) =>
                `<xhtml:link rel="alternate" hreflang="${lang}" href="${url(target)}"/>`,
            )
            .join('')
          return `<url><loc>${url(loc)}</loc>${links}</url>`
        })
        .join('')
      return res.end(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${body}</urlset>`,
      )
    }
    res.setHeader('Content-Type', 'text/html')
    const links = declarations(path)
    if (path === '/') {
      if (version.removed) delete links.fr
      if (version.replaced) links.fr = '/replacement/'
      if (version.relabel) {
        delete links.fr
        links['fr-be'] = '/fr/'
      }
    }
    let extra = ''
    if (path === '/fr/') {
      const back = version.back
      if (back)
        res.setHeader('Link', `</>; rel="alternate"; hreflang="${back}"`)
      if (version.cut) extra += '<link rel="alternate" hreflang="es">'
      if (version.noindex) extra += '<meta name="robots" content="noindex">'
    }
    if (path === '/replacement/') {
      res.end(
        `<html><head>${label('fr', path)}${label('en', '/')}</head></html>`,
      )
      return
    }
    const declarationsHtml = Object.entries(links)
      .map(([lang, target]) => label(lang, target))
      .join('')
    const nav =
      path === '/'
        ? [
            ...(version.noPage ? [] : ['/fr/']),
            ...(multiple ? ['/de/'] : []),
            ...(version.replaced ? ['/replacement/'] : []),
          ]
            .map((href) => `<a href="${href}">Store</a>`)
            .join('')
        : ''
    res.end(
      `<!doctype html><html><head><title>Catalog</title>${declarationsHtml}${extra}</head><body>${nav}</body></html>`,
    )
  })
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const start = `http://127.0.0.1:${server.address().port}/`
  await store.putProject({ name: project, url: start })
  const context = (day) => ({ store, env: {}, now: at(day) })
  const run = (id, params, day) =>
    runReport(id, { project, ...params }, context(day))
  const crawl = async (day, settings = {}) => {
    version = settings
    const { data } = await runReport(
      'site.crawl-large',
      {
        url: settings.start ?? start,
        seedSitemaps: sitemap,
        requestsPerSecond: 5000,
        ...(settings.pause ? { runLimit: 1 } : {}),
      },
      { store, network: { allowPrivate: true } },
    )
    assert.equal(data.status, settings.pause ? 'paused' : 'complete')
    // Date the capture itself, independent of when the offline report is read.
    for (const [name, field, time] of [
      ['meta', 'createdAt', at(day, 8)],
      ['state', 'updatedAt', at(settings.end ?? day, 9)],
    ]) {
      const file = join(data.directory, `${name}.json`)
      const record = JSON.parse(await readFile(file, 'utf8'))
      record[field] = time.toISOString()
      await writeFile(file, JSON.stringify(record))
    }
    return data.crawlId
  }
  const baseline = await crawl(-2, wrongLabel ? { back: 'es' } : {})
  const report = await runReport(
    'site.hreflang',
    {
      crawlId: baseline,
      problemsOnly: true,
      returnStatus: wrongLabel ? 'mismatch' : 'missing',
    },
    context(-1),
  )
  report.generatedAt = at(-1, 10).toISOString()
  await store.write('snapshot-language', report)
  const sync = (day = -1) =>
    run('issues.sync', { sources: [], snapshots: ['snapshot-language'] }, day)
  const before = requests
  const initial = await sync()
  assert.equal(requests, before)
  const code = wrongLabel ? 'hreflang-return-mismatch' : 'hreflang-no-return'
  const issues = (await run('issues.list', {}, -1)).data.issues.filter(
    (i) => i.code === code,
  )
  const expected = (multiple ? 3 : 1) * (sitemap ? 2 : 1)
  assert.equal(issues.length, expected)
  for (const issue of issues) {
    assert.ok(initial.data.changes.opened.includes(issue.id))
    assert.equal(issue.url, start)
    assert.equal(issue.alternate.crawlId, baseline)
    assert.equal(issue.alternate.snapshot, 'snapshot-language')
    assert.deepEqual(issue.alternate.selfLabels, ['en'])
  }
  const issue = (language = 'fr', channel = 'page') => {
    const i = issues.find(
      (i) =>
        i.alternate.language === language && i.alternate.channel === channel,
    )
    assert.ok(i, `${language} ${channel}`)
    assert.equal(i.alternate.target, url(language === 'de' ? '/de/' : '/fr/'))
    return i
  }
  const ship = async (...selected) => {
    for (const i of selected)
      await run('issues.update', { id: i.id, action: 'ship' }, 0)
  }
  const read = (i) => store.read(`issue-${project}-${i.id}`)
  const review = async (day, params = {}) => {
    const before = requests
    const response = await run(
      'issues.outcomes',
      { ids: issues.map((i) => i.id), ...params },
      day,
    )
    assert.equal(
      requests,
      before,
      'checkpoint verification should use only saved evidence',
    )
    return response
  }
  return {
    server,
    store,
    context,
    issues,
    issue,
    ship,
    review,
    read,
    sync,
    crawl,
    baseline,
    url,
  }
}

function point(r, i, day = 7) {
  const row = r.data.issues.find((x) => x.id === i.id)
  assert.ok(row)
  const cp = row.newCheckpoints.find((x) => x.day === day)
  assert.ok(cp, `no new checkpoint on day ${day}`)
  return cp
}
function pending(cp) {
  assert.equal(cp.deployment.status, 'not-checked')
  assert.equal(cp.retry, true)
}

test('saved language issues retain each exact target, locale and channel across imports and shipment', async (t) => {
  const p = await fixture(t, { multiple: true, sitemap: true })
  assert.equal(new Set(p.issues.map((i) => i.id)).size, 6)
  await p.ship(...p.issues)
  const second = await p.sync(2)
  assert.deepEqual(second.data.changes.opened, [])
  for (const i of p.issues) assert.equal((await p.read(i)).status, 'shipped')
  const verificationCrawlId = await p.crawl(8, { back: 'en', removed: true })
  const r = await p.review(10, { verificationCrawlId })
  // The French URL is present but only remains declared under fr-ca on the page.
  pending(point(r, p.issue('fr')))
  assert.equal(point(r, p.issue('fr-ca')).deployment.status, 'deployed')
  assert.equal(point(r, p.issue('de')).deployment.status, 'fix-not-deployed')
  for (const lang of ['fr', 'fr-ca', 'de']) {
    const i = p.issue(lang, 'sitemap')
    assert.equal(point(r, i).deployment.status, 'fix-not-deployed')
    assert.equal((await p.read(i)).status, 'shipped')
  }
  assert.equal((await p.read(p.issue('fr-ca'))).status, 'verified')
})

test('missing, relabeled, out-of-scope or incomplete language evidence stays retryable until the original pair is observed', async (t) => {
  const p = await fixture(t)
  const i = p.issue()
  await p.ship(i)
  // Serve identical markup on a second port to check origin isolation.
  const other = createServer(p.server.listeners('request')[0])
  other.listen(0, '127.0.0.1')
  await once(other, 'listening')
  t.after(() => new Promise((resolve) => other.close(resolve)))
  for (const settings of [
    { start: `http://127.0.0.1:${other.address().port}/`, back: 'en' },
    { removed: true, back: 'en' },
    { replaced: true, back: 'en' },
    { relabel: true, back: 'en' },
    { noPage: true },
    { back: 'en', cut: true },
    { back: 'en', noindex: true },
    { own: 'es', back: 'es' },
    { start: p.url('/different/') },
    { pause: true },
  ]) {
    const verificationCrawlId = await p.crawl(8, settings)
    const cp = point(await p.review(10, { verificationCrawlId }), i)
    pending(cp)
    assert.equal((await p.read(i)).status, 'shipped')
  }
  const verificationCrawlId = await p.crawl(9, { back: 'en' })
  const r = await p.review(11, { verificationCrawlId })
  assert.equal(point(r, i).deployment.status, 'deployed')
  const final = await p.read(i)
  assert.equal(final.status, 'verified')
  assert.equal(final.checkpoints.length, 1)
  assert.ok(!final.checkpoints[0].retry)
})

test('an offline checkpoint needs a completed post-window crawl and cannot reuse early, overlapping or future observations', async (t) => {
  const p = await fixture(t)
  const i = p.issue()
  await p.ship(i)
  for (const verificationCrawlId of [
    p.baseline,
    await p.crawl(-1, { back: 'en', end: 8 }),
    await p.crawl(5, { back: 'en', end: 9 }),
    await p.crawl(8, { back: 'en', end: 11 }),
  ])
    pending(
      point(await p.review(10, { verificationCrawlId, record: false }), i),
    )
  const verificationCrawlId = await p.crawl(9, { back: 'en' })
  const r = await p.review(32, { verificationCrawlId })
  assert.equal(point(r, i).deployment.status, 'deployed')
  pending(point(r, i, 28))
  const later = await p.crawl(30, { back: 'en' })
  const next = await p.review(33, { verificationCrawlId: later })
  assert.deepEqual(
    next.data.issues[0].newCheckpoints.map((c) => c.day),
    [28],
  )
  assert.equal(point(next, i, 28).deployment.status, 'deployed')
  const saved = await p.read(i)
  assert.deepEqual(
    saved.checkpoints.map((c) => c.day),
    [7, 28],
  )
  assert.equal(saved.checkpoints[0].computedAt, at(32).toISOString())
})

test('automatic saved verification resolves a repaired language mismatch then records its regression', async (t) => {
  const p = await fixture(t, { wrongLabel: true })
  const i = p.issue()
  await p.ship(i)
  await p.crawl(8, { back: 'en' })
  // A newer capture with a different start URL must not displace the original scope.
  await p.crawl(9, { start: p.url('/different/') })
  const r = await p.review(10)
  assert.equal(point(r, i).deployment.status, 'deployed')
  assert.equal((await p.read(i)).status, 'verified')
  await p.crawl(29, { back: 'es' })
  const check = await p.review(31)
  assert.equal(point(check, i, 28).deployment.status, 'fix-not-deployed')
  assert.equal((await p.read(i)).status, 'regressed')
  assert.ok(check.findings.some((f) => f.code === 'fix-not-deployed'))
})

test('local MCP and Node preview the same language checkpoints after the fixture server stops without writing the ledger', async (t) => {
  const p = await fixture(t)
  const i = p.issue()
  await p.ship(i)
  const verificationCrawlId = await p.crawl(92, { back: 'en' })
  await new Promise((resolve) => p.server.close(resolve))
  const params = { ids: [i.id], verificationCrawlId, record: false }
  const before = await p.read(i)
  const expected = await p.review(94, params)
  assert.deepEqual(
    expected.data.issues[0].newCheckpoints.map((c) => c.day),
    [7, 28, 56, 90],
  )
  for (const cp of expected.data.issues[0].newCheckpoints)
    assert.equal(cp.deployment.status, 'deployed')
  const server = createMcpServer(p.context(94))
  const client = new Client({ name: 'language-ledger', version: '1' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(left), client.connect(right)])
  try {
    const response = await client.callTool({
      name: 'seo_run',
      arguments: {
        id: 'issues.outcomes',
        params: { project, ...params },
        view: 'full',
      },
    })
    assert.ok(!response.isError)
    const actual = JSON.parse(response.content[0].text)
    assert.deepEqual(actual.data, expected.data)
    assert.deepEqual(actual.coverage, expected.coverage)
    assert.deepEqual(actual.findings, expected.findings)
    assert.deepEqual(await p.read(i), before)
  } finally {
    await client.close()
    await server.close()
  }
})

test('a sitemap correction cannot verify an unchanged missing page return on the same URL pair', async (t) => {
  const p = await fixture(t, { sitemap: true })
  await p.ship(...p.issues)
  const verificationCrawlId = await p.crawl(8, { mapBack: 'en' })
  const r = await p.review(10, { verificationCrawlId })
  assert.equal(point(r, p.issue()).deployment.status, 'fix-not-deployed')
  assert.equal(point(r, p.issue('fr', 'sitemap')).deployment.status, 'deployed')
  assert.equal((await p.read(p.issue())).status, 'shipped')
  assert.equal((await p.read(p.issue('fr', 'sitemap'))).status, 'verified')
})

test('saved language exports and CLI keep the exact declaration and evidence linked without recording a preview', async (t) => {
  const p = await fixture(t)
  const i = p.issue()
  await p.ship(i)
  const verificationCrawlId = await p.crawl(8, { back: 'en' })
  const before = await p.read(i)
  const report = await p.review(10, { verificationCrawlId, record: false })
  for (const format of ['csv', 'markdown', 'html']) {
    const data = renderReport(report, format)
    for (const value of [i.id, i.alternate.target, 'deployed', 'page', 'fr'])
      assert.ok(data.includes(value), `${format} ${value}`)
    if (format === 'csv') {
      for (const value of [
        'snapshot-language',
        verificationCrawlId,
        'crawlCompletedAt',
        'declarationChannel',
      ])
        assert.ok(data.includes(value), value)
    }
  }
  const output = JSON.parse(
    execFileSync(
      process.execPath,
      [
        'dist/cli.js',
        'reports',
        'run',
        'issues.outcomes',
        '--params',
        JSON.stringify({
          project,
          ids: [i.id],
          verificationCrawlId,
          record: false,
        }),
        '--format',
        'json',
      ],
      { env: { GWG_SEO_HOME: p.store.root, GWG_SEO_TELEMETRY: '0' } },
    ),
  )
  const row = output.data.issues[0]
  assert.equal(row.baselineSnapshot, 'snapshot-language')
  assert.equal(row.target, i.alternate.target)
  assert.equal(row.declarationChannel, 'page')
  assert.equal(row.newCheckpoints[0].deployment.status, 'deployed')
  for (const cp of row.newCheckpoints.slice(1))
    assert.equal(cp.deployment.status, 'not-checked')
  assert.deepEqual(await p.read(i), before)
})
