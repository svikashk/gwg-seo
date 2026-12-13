/** Run GWG builds against generated local ground truth. No provider or customer access. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { arch, platform, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { buildDigest } from './digest.mjs'
import {
  botPaths,
  bots,
  dns,
  expected,
  files,
  inventory,
  item,
  logFixture,
  mismatches,
  offers,
  oldLinks,
  paths,
  perimeter,
  provider,
  serve,
} from './fixtures.mjs'

const root = resolve(import.meta.dirname, '../..')
const fixtureTime = '2026-12-13T12:00:00Z'
const round = (n) => Math.round(n * 10000) / 10000
const rate = (a, b) => (b ? round(a / b) : null)
const duration = (t) => Math.round(performance.now() - t)
function metrics(tp, fp, fn) {
  return { tp, fp, fn, precision: rate(tp, tp + fp), recall: rate(tp, tp + fn) }
}
function score(truth, predicted) {
  const positives = new Set(predicted)
  const missing = truth.filter((key) => !positives.has(key))
  const extra = [...positives].filter((key) => !truth.includes(key))
  return {
    ...metrics(truth.length - missing.length, extra.length, missing.length),
    missing,
    extra,
  }
}
const context = {
  network: { allowPrivate: true, maxRequests: 1200 },
  now: new Date(fixtureTime),
  env: {},
  fetch: provider,
}
async function snapshot(label, index, scratch, playwright) {
  const dist = dirname(resolve(index))
  const target = join(scratch, label)
  const folder = join(target, 'dist')
  const pkg = JSON.parse(await readFile(join(dist, '../package.json'), 'utf8'))
  assert.equal(
    pkg.name,
    '@getwickedgrowth/seo',
    'Use a trusted local GWG SEO build',
  )
  await cp(dist, folder, { recursive: true })
  await writeFile(join(target, 'package.json'), JSON.stringify(pkg))
  await symlink(join(root, 'node_modules'), join(target, 'node_modules'), 'dir')
  const digest = await buildDigest(folder)
  if (playwright) {
    await mkdir(join(folder, 'node_modules'))
    await symlink(
      resolve(playwright),
      join(folder, 'node_modules', 'playwright'),
      'dir',
    )
  }
  const { runReport, describeReport } = await import(
    pathToFileURL(join(folder, 'index.js'))
  )
  return {
    label,
    version: pkg.version,
    digest,
    folder,
    target,
    canCompareHttp:
      !!describeReport('site.bot-access').inputSchema.properties
        ?.responseSample,
    run: (id, input, extra = {}) =>
      runReport(id, input, { ...context, ...extra }),
  }
}

async function audit(engine, origin) {
  const start = performance.now()
  const scope = { url: `${origin}/`, maxPages: 320, seedSitemaps: true }
  const predictions = {}
  const extras = {}
  const runs = []
  async function inspect(reportId, params, codes) {
    const t = performance.now()
    const result = await engine.run(reportId, params)
    console.error(engine.label, reportId, result.findings.length)
    for (const finding of result.findings) {
      const { url, code } = finding
      if (!codes.includes(code)) {
        extras[code] = (extras[code] ?? 0) + 1
        continue
      }
      predictions[code] ??= []
      predictions[code].push(new URL(url).pathname)
    }
    runs.push({
      reportId,
      ms: duration(t),
      status: result.coverage.status,
      findings: result.findings.length,
      // Preserve which report emitted each observation, including findings
      // outside the scored set. The two hreflang annotations share a path.
      evidence: result.findings.map(({ code, url, observation }) => ({
        code,
        ...(codes.includes(code) ? { path: new URL(url).pathname } : {}),
        ...(code === 'hreflang-no-return' && codes.includes(code)
          ? { language: observation.match(/\((fr|x-default)\)/)?.[1] }
          : {}),
      })),
      failures: result.data.failures?.length ?? 0,
    })
    return result
  }
  const sharedScope = [
    ['site.canonicals', 'canonical-loop'],
    ['site.hreflang', 'hreflang-no-return'],
    ['site.internal-links', 'orphan-page'],
    ['site.schema-validate', 'schema-invalid-json'],
    ['site.freshness', 'content-stale'],
  ]
  const [crawl, template] = await Promise.all([
    inspect('site.crawl', scope, ['duplicate-title', 'indexing-directive']),
    inspect('site.template-audit', { ...scope, maxPages: 200, thinWords: 80 }, [
      'thin-page',
    ]),
    ...sharedScope.map(([id, code]) => inspect(id, scope, [code])),
  ])
  const absolute = (p) => origin + p
  await inspect(
    'site.redirects',
    { urls: oldLinks.map(absolute), variants: false },
    ['redirect-chain'],
  )
  await inspect('site.schema-match', { urls: offers.map(absolute) }, [
    'schema-price-mismatch',
  ])
  await inspect('site.bot-access', { url: scope.url, paths: botPaths }, [
    'ai-crawler-blocked',
  ])
  await inspect('ai.llms-coverage', { url: scope.url }, ['llms-dead-link'])
  let rendered = 0
  try {
    const render = await inspect(
      'site.render-compare',
      { url: scope.url, urls: offers.map(absolute), maxPages: offers.length },
      ['js-only-links'],
    )
    rendered = render.data.pages.length
  } catch (error) {
    if (error.code !== 'RENDERER_MISSING') throw error
    runs.push({ reportId: 'site.render-compare', status: 'RENDERER_MISSING' })
  }
  const byCode = Object.fromEntries(
    Object.entries(expected).map(([code, paths]) => [
      code,
      {
        ...score(paths, predictions[code] ?? []),
        observed: predictions[code] ?? [],
      },
    ]),
  )
  const observed = Object.values(byCode)
  const sum = (key) => observed.reduce((a, s) => a + s[key], 0)
  return {
    ...metrics(sum('tp'), sum('fp'), sum('fn')),
    ms: duration(start),
    crawled: crawl.data.pages.length,
    sitemapSeeds: crawl.data.sitemapSeeds.urls,
    expectedPages: inventory.length,
    templatePages: template.data.pagesCrawled,
    rendered,
    byCode,
    unscoredFindings: extras,
    runs,
  }
}

// Only the loopback harness issues the synthetic agent requests. The
// candidate receives the observations without the fixture's policy answers.
async function responses(fixture) {
  const rows = []
  for (const agent of bots)
    for (const path of paths) {
      const url = fixture.origin + path
      const probe = await fetch(url, {
        headers: { 'User-Agent': agent },
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      })
      await probe.body?.cancel()
      assert.equal(probe.status, fixture.status(agent))
      rows.push({ agent, url, status: probe.status, observedAt: fixtureTime })
    }
  return rows
}

// Store paths against the fixture number instead of retaining ephemeral
// server ports. Check the original absolute URL before removing the origin.
function httpVerdicts(http, samples) {
  assert.equal(http.source, 'fixture')
  assert.equal(http.rows.length, samples.length)
  const indexed = new Map()
  for (const row of http.rows) {
    const probe = samples[row.index]
    assert(
      Number.isSafeInteger(row.index) && probe && !indexed.has(row.index),
      'Missing, unknown or repeated T4 sample index',
    )
    assert.equal(row.agent, probe.agent)
    assert.equal(row.url, probe.url)
    assert.equal(row.status, probe.status)
    assert.equal(Date.parse(row.observedAt), Date.parse(probe.observedAt))
    const {
      index,
      agent,
      status,
      observedAt,
      allowed,
      allowedButDenied,
      outcome,
    } = row
    indexed.set(index, {
      index,
      agent,
      path: new URL(row.url).pathname,
      status,
      observedAt,
      allowed,
      allowedButDenied,
      outcome,
    })
  }
  return indexed
}

export async function access(engine) {
  const start = performance.now()
  const compare = engine.canCompareHttp
  if (engine.label === 'candidate')
    assert(
      compare,
      'Rebuild the candidate with site.bot-access responseSample support.',
    )
  const results = []
  const observations = {}
  const byAgent = Object.fromEntries(
    bots.map((agent) => [
      agent,
      {
        decisions: 0,
        correct: 0,
        allowedButDenied: 0,
        ...(compare
          ? { httpVerdictsFromEngine: 0, httpAllowedButDeniedFromEngine: 0 }
          : {}),
      },
    ]),
  )
  let llmsRight = 0,
    allowedButDenied = 0,
    truthChecks = 0
  const blocked = [],
    predicted = [],
    unknown = []
  for (let i = 0; i < 20; i++) {
    const fixture = await perimeter(i)
    try {
      const url = `${fixture.origin}/`
      const samples = await responses(fixture)
      const rules = await engine.run('site.bot-access', {
        url,
        paths,
        ...(compare
          ? {
              responseSample: {
                source: 'fixture',
                rows: structuredClone(samples),
              },
            }
          : {}),
      })
      const http = rules.data.http
      const verdicts = compare ? httpVerdicts(http, samples) : null
      const files = await engine.run('ai.llms-coverage', { url })
      const observed = files.data.files.find((file) =>
        file.url.endsWith('/llms.txt'),
      )?.present
      if (observed === fixture.llms) llmsRight++
      let policyCorrect = 0,
        index = 0
      for (const agent of bots) {
        const row = rules.data.crawlers.find((c) => c.agent === agent)
        for (const path of paths) {
          const key = `${i} ${agent} ${path}`
          const expectedAllow = fixture.allowed(agent, path)
          const actual = row?.paths.find(
            (p) => p.url === fixture.origin + path,
          )?.allowed
          if (!expectedAllow) blocked.push(key)
          if (actual === false) predicted.push(key)
          if (actual == null) unknown.push(key)
          byAgent[agent].decisions++
          if (actual === expectedAllow) {
            policyCorrect++
            byAgent[agent].correct++
          }
          const probe = samples[index]
          const verdict = verdicts?.get(index)
          index++
          observations[key] = {
            allowed: actual ?? null,
            status: probe.status,
            ...(verdict ? { http: verdict } : {}),
          }
          if (typeof verdict?.allowedButDenied === 'boolean') {
            byAgent[agent].httpVerdictsFromEngine++
            if (verdict.allowedButDenied)
              byAgent[agent].httpAllowedButDeniedFromEngine++
          }
          truthChecks++
          if (expectedAllow && probe.status === 403) {
            allowedButDenied++
            byAgent[agent].allowedButDenied++
          }
        }
      }
      results.push({
        origin: i,
        policyCorrect,
        llms: fixture.llms,
        reported: observed,
        ...(compare
          ? { httpSource: http.source, httpSummary: http.summary }
          : {}),
      })
    } finally {
      await fixture.close()
    }
  }
  return {
    ms: duration(start),
    origins: results.length,
    observations,
    decisions: truthChecks,
    correct: results.reduce((s, r) => s + r.policyCorrect, 0),
    unknown,
    blocked: score(blocked, predicted),
    byAgent,
    llmsRight,
    allowedButDenied,
    httpComparison: compare ? 'fixture' : 'unsupported',
    httpVerdictsFromEngine: Object.values(byAgent).reduce(
      (n, r) => n + (r.httpVerdictsFromEngine ?? 0),
      0,
    ),
    httpAllowedButDeniedFromEngine: compare
      ? Object.values(byAgent).reduce(
          (n, r) => n + r.httpAllowedButDeniedFromEngine,
          0,
        )
      : null,
    results,
  }
}

async function spoofing(engine) {
  const start = performance.now()
  const file = join(engine.target, 'synthetic.log')
  const { populations, text } = logFixture()
  await writeFile(file, text)
  const { setDnsResolver, verifyCrawlers } = await import(
    pathToFileURL(join(engine.folder, 'reports/deep-render-verify.js'))
  )
  setDnsResolver(dns)
  try {
    const r = await engine.run(
      'site.access-logs',
      { verify: true, file },
      { allowFiles: true },
    )
    // The report lists only spoofed addresses. Replay its verification
    // function on all six claimed identities without giving it the labels.
    const claims = new Map()
    for (const [agent, ip] of populations) {
      if (agent === 'Mozilla') continue
      const family = agent === 'Googlebot' ? 'Google' : 'OpenAI GPTBot'
      if (!claims.has(family)) claims.set(family, new Set())
      claims.get(family).add(ip)
    }
    const { verdicts } = await verifyCrawlers(claims, { fetch: provider })
    const identities = [...claims].flatMap(([family, ips]) =>
      [...ips].map((ip) => ({
        family,
        ip,
        verdict: verdicts.get(family)?.get(ip),
      })),
    )
    const found = r.data.crawlers.flatMap((c) =>
      c.verification.spoofedIps.map((x) => ({ family: c.family, ...x })),
    )
    let tp = 0,
      fp = 0
    const expectedSpoof = populations.filter((p) => p[3])
    for (const hit of found) {
      const expected = expectedSpoof.find(
        ([bot, ip]) =>
          hit.ip === ip &&
          hit.family === (bot === 'Googlebot' ? 'Google' : 'OpenAI GPTBot'),
      )
      if (expected) tp += Math.min(hit.hits, expected[2])
      fp += Math.max(0, hit.hits - (expected?.[2] ?? 0))
    }
    const flagged = r.data.crawlers.reduce(
      (s, c) => s + c.verification.hits.spoofed,
      0,
    )
    assert.equal(
      tp + fp,
      flagged,
      'All flagged IPs must fit the sample before scoring',
    )
    return {
      ...metrics(tp, fp, 500 - tp),
      ms: duration(start),
      parsed: r.data.parsed,
      identities,
      found,
      crawlers: r.data.crawlers.map((c) => ({
        family: c.family,
        ...c.verification.hits,
      })),
    }
  } finally {
    setDnsResolver(undefined)
  }
}

async function claims(engine, origin) {
  const start = performance.now()
  const observed = []
  let checked = 0,
    pages = 0
  for (let offset = 0; offset < files.length; offset += 10) {
    const result = await engine.run('site.schema-match', {
      urls: files.slice(offset, offset + 10).map((p) => origin + p),
    })
    for (const page of result.data.pages) {
      pages++
      checked += page.claimsChecked
      for (const claim of page.claims)
        if (!claim.visible)
          observed.push(`${claim.property} ${new URL(page.url).pathname}`)
    }
  }
  const truth = Object.entries(mismatches).flatMap(([property, ids]) =>
    ids.map((n) => `${property} /reviews/${n}`),
  )
  return {
    ...score(truth, observed),
    ms: duration(start),
    pages,
    checked,
    observed,
  }
}

async function firstAudit(engine, origin) {
  const timings = []
  const observations = []
  let bytes
  for (let i = 0; i < 5; i++) {
    const home = await mkdtemp(join(engine.target, 'home-'))
    const start = performance.now()
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        join(engine.folder, 'cli.js'),
        'audit',
        origin + item(13),
        '--allow-private',
      ],
      {
        cwd: home,
        env: {
          HOME: home,
          USERPROFILE: home,
          CI: 'true',
          GWG_SEO_TELEMETRY: '0',
          DO_NOT_TRACK: '1',
        },
        timeout: 30000,
        maxBuffer: 2000000,
      },
    )
    const r = JSON.parse(stdout)
    const elapsed = duration(start)
    assert.equal(r.id, 'page.audit')
    const hit = r.findings.find(
      (f) =>
        f.code === 'indexing-directive' &&
        f.url === origin + item(13) &&
        f.verify.trim().length > 20 &&
        /index/i.test(f.verify),
    )
    assert(hit)
    assert.equal(r.data.status, 200)
    timings.push(elapsed)
    bytes = Buffer.byteLength(stdout)
    observations.push({
      id: r.id,
      ms: elapsed,
      bytes,
      status: r.data.status,
      code: hit.code,
      path: new URL(hit.url).pathname,
      verify: hit.verify,
    })
  }
  return {
    observations,
    attempts: timings.length,
    processMs: timings,
    medianMs: [...timings].sort((a, b) => a - b)[2],
    lastBytes: bytes,
    stepsAfterInstall: 1,
    accountRequired: false,
  }
}
async function main() {
  const { values } = parseArgs({
    options: { baseline: { type: 'string' }, playwright: { type: 'string' } },
  })
  const scratch = await mkdtemp(join(tmpdir(), 'gwg-local-bench-'))
  try {
    const engines = []
    if (values.baseline)
      engines.push(
        await snapshot('baseline', values.baseline, scratch, values.playwright),
      )
    engines.push(
      await snapshot(
        'candidate',
        join(root, 'dist/index.js'),
        scratch,
        values.playwright,
      ),
    )
    const result = {
      evidenceVersion: 4,
      capturedAt: new Date().toISOString(),
      fixtureTime,
      playwright: await readFile(
        join(
          values.playwright ?? join(root, 'node_modules/playwright'),
          'package.json',
        ),
        'utf8',
      )
        .then((raw) => JSON.parse(raw).version)
        .catch(() => null),
      node: process.version,
      platform: platform(),
      arch: arch(),
      providerCostUsd: 0,
      engines: [],
    }
    const fixture = await serve()
    try {
      for (const engine of engines) {
        const { label, version, digest } = engine
        const T12 = await firstAudit(engine, fixture.origin)
        result.engines.push({ label, version, digest, T12 })
        console.error(label, 'T12', T12.medianMs)
      }
      await Promise.all(
        engines.map(async (engine, i) => {
          const record = result.engines[i]
          for (const [task, fn] of Object.entries({
            T5: spoofing,
            T11: claims,
            T4: access,
            T1: audit,
          })) {
            record[task] = await fn(engine, fixture.origin)
            console.error(engine.label, task, record[task].ms)
          }
        }),
      )
      console.log(JSON.stringify(result, null, 2))
    } finally {
      await fixture.close()
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
if (import.meta.main) await main()
