/** Recompute the counts from the fixture and saved observations, independently
 * of the report implementation and of the runner's scoring functions. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { buildDigest } from './digest.mjs'
import {
  bots,
  expected,
  files,
  inventory,
  logFixture,
  mismatches,
  paths,
} from './fixtures.mjs'

const sum = (xs, f) => xs.reduce((s, x) => s + f(x), 0)
const count = (v, name) =>
  assert(Number.isSafeInteger(v) && v >= 0, `Invalid count: ${name}`)
const rate = (n, d) => (d === 0 ? null : Math.round((10000 * n) / d) / 10000)
function sameKeys(actual, expected, name) {
  assert.equal(actual.length, new Set(actual).size, `Duplicate ${name}`)
  assert.deepEqual([...actual].sort(), [...expected].sort(), name)
}
function verifyRates(row, tp, fp, fn, name) {
  for (const [k, v] of Object.entries({
    tp,
    fp,
    fn,
    precision: rate(tp, tp + fp),
    recall: rate(tp, tp + fn),
  }))
    assert.equal(row[k], v, `${name} ${k}`)
}
function score(row, truth, observations, name) {
  const actual = new Set(observations)
  const known = new Set(truth)
  const missing = truth.filter((k) => !actual.has(k))
  const extra = [...actual].filter((k) => !known.has(k))
  sameKeys(row.missing, missing, `${name} missing`)
  sameKeys(row.extra, extra, `${name} extra`)
  verifyRates(
    row,
    truth.length - missing.length,
    extra.length,
    missing.length,
    name,
  )
}
// Legacy records retained differences, but omitted the full positive list.
function fromDifferences(truth, row) {
  return [...truth.filter((k) => !row.missing.includes(k)), ...row.extra]
}
const reports = [
  'site.crawl',
  'site.template-audit',
  'site.canonicals',
  'site.hreflang',
  'site.internal-links',
  'site.schema-validate',
  'site.freshness',
  'site.redirects',
  'site.schema-match',
  'site.bot-access',
  'ai.llms-coverage',
  'site.render-compare',
]
function audit(t, full) {
  for (const k of ['expectedPages', 'crawled', 'sitemapSeeds'])
    assert.equal(t[k], inventory.length, `T1 ${k}`)
  assert.equal(t.templatePages, 200)
  assert.equal(t.rendered, 10, 'T1 requires matching Chromium and Playwright')
  sameKeys(
    t.runs.map((r) => r.reportId),
    reports,
    'T1 report IDs',
  )
  for (const r of t.runs) {
    assert.equal(r.failures, 0)
    assert(['partial', 'complete'].includes(r.status))
    count(r.ms, 'report duration')
    count(r.findings, 'report findings')
  }
  sameKeys(Object.keys(t.byCode), Object.keys(expected), 'T1 defect codes')
  let matched = 0,
    fp = 0,
    fn = 0
  for (const [code, truth] of Object.entries(expected)) {
    const row = t.byCode[code]
    const observations = full ? row.observed : fromDifferences(truth, row)
    assert(
      Array.isArray(observations) &&
        observations.every((p) => typeof p === 'string' && p.startsWith('/')),
    )
    score(row, truth, observations, `T1 ${code}`)
    matched += observations.length
    fp += row.fp
    fn += row.fn
  }
  verifyRates(t, 40 - fn, fp, fn, 'T1')
  const other = Object.values(t.unscoredFindings)
  for (const v of other) count(v, 'T1 other findings')
  const reported = sum(t.runs, (r) => r.findings)
  const included = matched + sum(other, (n) => n)
  if (full) assert.equal(reported, included, 'T1 reconciliation')
  else
    assert(
      reported >= included,
      'T1 reported fewer findings than unique outcomes',
    )
}
// Rebuild expected outcomes using the independent fixture matrix below,
// including blocked paths that returned 403. Those are HTTP denials but
// cannot be counted as contradictions with a policy allowance.
function verifyHttpSummary(result, rows) {
  const denied = rows.filter((row) => row.status === 403)
  const conflicts = denied.filter((row) => row.allowed)
  assert.equal(result.httpSource, 'fixture')
  assert.deepEqual(
    result.httpSummary,
    {
      observations: rows.length,
      pairs: rows.length,
      denied: denied.length,
      allowedButDenied: conflicts.length,
      allowedButDeniedPairs: conflicts.length,
      mixedPairs: 0,
      unknownPolicy: 0,
      success: rows.length - denied.length,
      redirect: 0,
      rateLimited: 0,
      other: 0,
    },
    'T4 returned HTTP summary',
  )
}
function access(t, full, hasHttp, label, fixtureTime) {
  const compared = hasHttp && t.httpComparison === 'fixture'
  if (hasHttp) {
    if (label === 'candidate')
      assert(compared, 'Missing T4 candidate HTTP evidence')
    else
      assert(
        compared || t.httpComparison === 'unsupported',
        'Invalid baseline T4 HTTP scope',
      )
  } else {
    assert(
      !('httpComparison' in t) && !('httpAllowedButDeniedFromEngine' in t),
      'Unexpected T4 HTTP evidence before version 3',
    )
  }
  const blocked = [],
    matrix = []
  for (let origin = 0; origin < 20; origin++) {
    for (const [i, agent] of bots.entries()) {
      const scope = (origin + i) % 4
      for (const path of paths) {
        const key = `${origin} ${agent} ${path}`
        const allowed =
          scope !== 0 && !(scope === 1 && path === '/members/data')
        const status = (i * 3 + origin) % 5 === 0 ? 403 : 200
        matrix.push({
          key,
          origin,
          agent,
          path,
          allowed,
          status,
          index: i * paths.length + paths.indexOf(path),
        })
        if (!allowed) blocked.push(key)
      }
    }
  }
  const keys = matrix.map((x) => x.key)
  const observations = full ? t.observations : null
  if (full) sameKeys(Object.keys(observations), keys, 'T4 policy observations')
  const reported = new Set(
    full
      ? keys.filter((k) => observations[k].allowed === false)
      : fromDifferences(blocked, t.blocked),
  )
  const unknown = new Set(t.unknown)
  sameKeys(
    t.unknown,
    full ? keys.filter((k) => observations[k].allowed === null) : [...unknown],
    'T4 unknown',
  )
  for (const k of unknown) assert(keys.includes(k) && !reported.has(k))
  for (const k of reported) assert(keys.includes(k))
  score(t.blocked, blocked, [...reported], 'T4 blocked')
  for (const row of matrix) {
    if (full) {
      assert([true, false, null].includes(observations[row.key].allowed))
      assert.equal(observations[row.key].status, row.status, 'T4 HTTP probe')
      if (compared) {
        const denied = row.status === 403
        assert.deepEqual(
          observations[row.key].http,
          {
            index: row.index,
            agent: row.agent,
            path: row.path,
            status: row.status,
            observedAt: fixtureTime,
            allowed: row.allowed,
            allowedButDenied: row.allowed && denied,
            outcome: denied ? 'denied' : 'success',
          },
          `T4 engine response ${row.key}`,
        )
        assert.equal(
          observations[row.key].allowed,
          row.allowed,
          'T4 policy and response must agree',
        )
      } else
        assert(
          !('http' in observations[row.key]),
          'Unexpected T4 engine response',
        )
    }
    row.correct =
      !unknown.has(row.key) && row.allowed === !reported.has(row.key)
  }
  const right = (rows) => rows.filter((o) => o.correct).length
  const denied = (rows) =>
    rows.filter((o) => o.allowed && o.status === 403).length
  assert.equal(t.origins, 20)
  assert.equal(t.decisions, matrix.length)
  assert.equal(t.allowedButDenied, denied(matrix))
  assert.equal(t.correct, right(matrix))
  assert.equal(
    t.httpVerdictsFromEngine,
    compared ? matrix.length : 0,
    'T4 classified responses',
  )
  if (hasHttp)
    assert.equal(
      t.httpAllowedButDeniedFromEngine,
      compared ? denied(matrix) : null,
      'T4 classified denials on allowed paths',
    )
  sameKeys(Object.keys(t.byAgent), bots, 'T4 bots')
  for (const agent of bots) {
    const rows = matrix.filter((r) => r.agent === agent)
    assert.deepEqual(
      t.byAgent[agent],
      {
        decisions: rows.length,
        correct: right(rows),
        allowedButDenied: denied(rows),
        ...(compared
          ? {
              httpVerdictsFromEngine: rows.length,
              httpAllowedButDeniedFromEngine: denied(rows),
            }
          : {}),
      },
      `T4 ${agent}`,
    )
  }
  sameKeys(
    t.results.map((r) => r.origin),
    Array.from({ length: 20 }, (_, i) => i),
    'T4 origins',
  )
  for (const r of t.results) {
    assert.equal(r.llms, r.origin % 2 === 0)
    if (compared)
      verifyHttpSummary(
        r,
        matrix.filter((x) => x.origin === r.origin),
      )
    else
      assert(
        !('httpSummary' in r || 'httpSource' in r),
        'Unexpected T4 summary',
      )
    assert.equal(
      r.policyCorrect,
      right(matrix.filter((o) => o.origin === r.origin)),
    )
  }
  assert.equal(
    t.llmsRight,
    t.results.filter((r) => r.llms === r.reported).length,
    'T4 llms.txt',
  )
}
function logs(t) {
  const { populations } = logFixture()
  const family = (name) => (name === 'Googlebot' ? 'Google' : 'OpenAI GPTBot')
  assert.equal(
    t.parsed,
    sum(populations, (p) => p[2]),
  )
  const claimed = populations.filter((p) => p[0] !== 'Mozilla')
  const truth = claimed.filter((p) => p[3])
  const seen = new Set()
  let tp = 0,
    fp = 0
  for (const hit of t.found) {
    assert(!seen.has(hit.ip), 'T5 repeated IP')
    seen.add(hit.ip)
    const match = claimed.find((p) => p[1] === hit.ip)
    assert(match && family(match[0]) === hit.family, 'T5 unknown IP or family')
    count(hit.hits, 'T5 hits')
    assert(hit.hits > 0 && hit.hits <= match[2], 'T5 excess or empty hits')
    if (match[3]) tp += hit.hits
    else fp += hit.hits
  }
  verifyRates(t, tp, fp, sum(truth, (p) => p[2]) - tp, 'T5')
  sameKeys(
    t.crawlers.map((c) => c.family),
    ['Google', 'OpenAI GPTBot'],
    'T5 families',
  )
  for (const c of t.crawlers) {
    for (const k of ['verified', 'unverifiable', 'spoofed']) count(c[k], k)
    assert.equal(
      c.spoofed,
      sum(t.found, (h) => (h.family === c.family ? h.hits : 0)),
      'T5 spoofed',
    )
    assert.equal(
      c.verified + c.unverifiable + c.spoofed,
      sum(claimed, (p) => (family(p[0]) === c.family ? p[2] : 0)),
      'T5 family total',
    )
  }
}
function schema(t) {
  const truth = Object.entries(mismatches).flatMap(([key, ids]) =>
    ids.map((i) => `${key} /reviews/${i}`),
  )
  assert.equal(t.pages, files.length)
  assert.equal(t.checked, 68)
  assert.equal(
    t.observed.length,
    new Set(t.observed).size,
    'T11 duplicate observations',
  )
  score(t, truth, t.observed, 'T11')
}
function onboarding(t, full) {
  assert.equal(t.attempts, 5)
  assert.equal(t.processMs.length, 5)
  assert.equal(t.stepsAfterInstall, 1)
  assert.equal(t.accountRequired, false)
  count(t.lastBytes, 'T12 bytes')
  assert(t.lastBytes > 0)
  for (const ms of t.processMs) {
    count(ms, 'T12 timing')
    assert(ms < 300000, 'T12 five minute limit exceeded')
  }
  assert.equal(t.medianMs, [...t.processMs].sort((a, b) => a - b)[2])
  if (full) {
    assert.equal(t.observations.length, 5)
    for (const [i, row] of t.observations.entries()) {
      assert.equal(row.ms, t.processMs[i])
      assert.equal(row.status, 200)
      assert.equal(row.id, 'page.audit')
      assert.equal(row.code, 'indexing-directive')
      assert.equal(row.path, '/products/13')
      assert(row.verify.length > 20 && typeof row.verify === 'string')
      count(row.bytes, 'T12 response bytes')
      assert(row.bytes > 0)
    }
    assert.equal(t.lastBytes, t.observations.at(-1).bytes)
  }
}
export function verify(
  recorded,
  requireObservations = false,
  requireHttp = false,
) {
  const hasHttp = recorded.evidenceVersion === 3
  if (requireHttp)
    assert(hasHttp, 'Expected evidenceVersion 3 HTTP observations')
  const full = recorded.evidenceVersion === 2 || hasHttp
  if (!full)
    for (const e of recorded.engines) {
      assert(
        !('observations' in e.T4) &&
          !('observations' in e.T12) &&
          Object.values(e.T1.byCode).every((row) => !('observed' in row)),
        'Missing evidence version',
      )
    }
  if (requireObservations || recorded.evidenceVersion !== undefined)
    assert(full, 'Expected evidenceVersion 2 or 3 observations')
  assert.equal(recorded.providerCostUsd, 0)
  assert.equal(recorded.fixtureTime, '2026-12-13T12:00:00Z')
  assert.deepEqual(
    recorded.engines.map((e) => e.label),
    recorded.engines.length === 1 ? ['candidate'] : ['baseline', 'candidate'],
  )
  for (const e of recorded.engines) {
    assert.match(e.digest, /^[a-f0-9]{64}$/)
    for (const key of ['T1', 'T4', 'T5', 'T11']) count(e[key].ms, key)
    audit(e.T1, full)
    access(e.T4, full, hasHttp, e.label, recorded.fixtureTime)
    logs(e.T5)
    schema(e.T11)
    onboarding(e.T12, full)
  }
  const candidate = recorded.engines.at(-1)
  for (const id of ['T1', 'T5', 'T11']) {
    assert.equal(candidate[id].fp, 0, `${id}: unexpected positives`)
    assert.equal(candidate[id].fn, 0, `${id}: missed cases`)
  }
  assert.equal(candidate.T4.correct, 360)
  assert.equal(candidate.T4.llmsRight, 20)
  return full
}

export async function assertBuild(recorded, label, folder) {
  const build = recorded.engines.find((e) => e.label === label)
  assert(build, `Missing ${label} in this record`)
  assert.equal(
    await buildDigest(folder),
    build.digest,
    `${label} digest mismatch. Rerun the comparison on the selected builds.`,
  )
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: {
      'require-observations': { type: 'boolean' },
      'require-http': { type: 'boolean' },
      'candidate-dist': { type: 'string' },
      'baseline-dist': { type: 'string' },
    },
    allowPositionals: true,
  })
  assert(positionals.length <= 1, 'Supply one recorded benchmark result.')
  const file =
    positionals[0] ??
    resolve(import.meta.dirname, '../../docs/benchmark-results.json')
  const recorded = JSON.parse(await readFile(file, 'utf8'))
  const full = verify(
    recorded,
    values['require-observations'],
    values['require-http'],
  )
  if (recorded.evidenceVersion === 3) {
    const t = recorded.engines.at(-1).T4
    console.log(
      `Verified ${t.httpVerdictsFromEngine} candidate fixture responses, including ${t.httpAllowedButDeniedFromEngine} HTTP denials on allowed paths.`,
    )
  }
  for (const label of ['baseline', 'candidate']) {
    const folder = values[`${label}-dist`]
    if (folder !== undefined) {
      await assertBuild(recorded, label, folder)
      console.log(`Matched ${label} JavaScript digest.`)
    }
  }
  console.log(
    full
      ? 'Verified all five local tasks against recorded observations.'
      : 'Legacy summary checked. Full observations unavailable for T1, T4 and T12.',
  )
}
