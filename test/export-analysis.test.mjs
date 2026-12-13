import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { briefReport, runReport } from '../dist/index.js'
import { encoded } from '../dist/model.js'

const links = 'links.referring-domains'
const ranks = 'keywords.domain-summary'
const scope = { source: 'Fictional observations', observedOn: '2025-08-28' }
const input = (id, csv) =>
  id === links
    ? { target: 'a.example', supplied: { ...scope, csv } }
    : {
        domain: 'a.example',
        supplied: { ...scope, market: 'US en desktop', csv },
      }
const csv = [
  'source,target,anchor,rel,target_status',
  'https://d.example/1,https://a.example/gone,"Acme, Inc",nofollow,410',
  'https://d.example/1,https://a.example/gone,"Acme, Inc",NOFOLLOW,410',
  'https://www.d.example/2,https://a.example/gone,"Acme, Inc",,',
  'https://www.d.example/2,https://b.example/,B,ugc,',
  'https://a.example/b,https://b.example/,B,follow,',
  'https://b.example/b,https://b.example/,B,follow,',
  'https://w.example/b,https://b.example/,B,follow,',
  'https://w.example/c,https://c.example/,C,follow,',
  'https://blog.example/1,https://a.example/new,A,follow,503',
  'https://other.example/x,https://a.example/gone,A,follow,',
].join('\n')
const ranking = [
  'keyword,url,position,monthly_volume,ctr_low_pct,ctr_high_pct',
  'red,https://a.example/a,4,1000,2,4',
  'RED,https://b.example/b,2,1000,7,10',
  'red,https://b.example/c,5,1000,1,1',
  'red,https://c.example/c,1,1000,9,12',
  'blue,https://b.example/b,5,1200,3,6',
  'green,https://a.example/a,1,200,4,8',
  'green,https://b.example/c,2,200,,',
  'black,https://a.example/p,6,0,0,0',
  'black,https://c.example/p,9,0,0,0',
  'gray,https://a.example/p,6,20,3,5',
  'gray,https://c.example/p,6,20,3,5',
].join('\n')
const local = async (id, p) => {
  let calls = 0
  const deny = async () => {
    calls++
    throw Error('unexpected network')
  }
  try {
    return await runReport(id, p, {
      fetch: deny,
      env: {},
      now: new Date('2025-10-01'),
    })
  } finally {
    assert.equal(calls, 0)
  }
}
test('supplied backlinks distinguish repeated template labels and reported target errors from authority or spam', async () => {
  const r = await local(links, input(links, csv))
  assert.deepEqual(r.data.summary, {
    referringHosts: 4,
    candidateGaps: 1,
    multipleRivals: 1,
    ownTargets: 2,
    knownOwnStatuses: 2,
    errorTargets: 1,
    repeatedAnchorHosts: 1,
    excluded: 2,
    duplicates: 1,
  })
  const d = r.data.domains.find((d) => d.domain === 'd.example')
  assert.equal(d.links, 3)
  assert.equal(d.sourcePages, 2)
  assert.equal(d.restricted, 2)
  assert.equal(d.unknownRel, 1)
  assert.equal(d.errorRecord, 1)
  assert.equal(d.exampleError, 'https://a.example/gone')
  assert.deepEqual(d.repeatedAnchor, { anchor: 'acme, inc', pages: 2 })
  assert.equal(r.data.domains[0].decision, 'Check missing link')
  assert.equal(r.data.costUsd, 0)
  assert.equal(r.coverage.status, 'partial')
  assert.ok(!('rank' in d) && !('spamScore' in d))
  const small = await local(links, { ...input(links, csv), limit: 1 })
  assert.equal(small.data.domains.length, 1)
  assert.deepEqual(small.data.summary, r.data.summary)
  assert.ok(briefReport(r).evidence.some((e) => e.ref === '/data/summary'))
})
test('supplied rank scenarios use matched volumes and per-rival pairs, distinguish explicit zero, ties and missing evidence', async () => {
  const p = input(ranks, ranking)
  const r = await local(ranks, p)
  const { summary, competitors, rows } = r.data
  assert.equal(r.data.costUsd, 0)
  assert.deepEqual(summary, {
    queries: 5,
    ownerKeywords: 4,
    withRivals: 5,
    missingOwner: 1,
    assumptions: true,
    competitors: 2,
  })
  const b = competitors.find((c) => c.domain === 'b.example'),
    c = competitors.find((c) => c.domain === 'c.example')
  assert.equal(b.sharedKeywords, 2)
  assert.equal(b.pairedEstimates, 1)
  assert.deepEqual(b.estimateRecords, [[1, 2]])
  assert.deepEqual(b.ownMonthlyClicks, { low: 20, high: 40 })
  assert.deepEqual(b.rivalMonthlyClicks, { low: 70, high: 100 })
  assert.equal(c.ties, 1)
  assert.equal(c.pairedEstimates, 2)
  assert.equal(rows[0].gap, 3)
  assert.deepEqual(rows.find((r) => r.keyword === 'black').best.monthlyClicks, {
    low: 0,
    high: 0,
  })
  assert.equal(rows.find((r) => r.keyword === 'blue').own, null)
  assert.equal(rows.find((r) => r.keyword === 'green').best.monthlyClicks, null)
  assert.equal(r.coverage.status, 'partial')
  const tsv = await local(ranks, input(ranks, ranking.replaceAll(',', '\t')))
  assert.deepEqual(tsv.data, r.data)
  const cli = JSON.parse(
    execFileSync(
      process.execPath,
      [
        'dist/cli.js',
        'reports',
        'run',
        ranks,
        '--params-stdin',
        '--format',
        'json',
      ],
      {
        input: JSON.stringify(p),
        env: { ...process.env, GWG_SEO_TELEMETRY: '0' },
      },
    ),
  )
  assert.deepEqual(cli.data, r.data)
})
test('without exported volume or CTR assumptions there is no traffic and no invented competitor', async () => {
  const text = 'keyword,url,position\r\n"x, ""y""",https://a.example/a,8'
  assert.equal(
    (await local(ranks, input(ranks, text))).coverage.status,
    'unavailable',
  )
  const result = await local(
    ranks,
    input(ranks, `${text}\r\n"x, ""y""",https://b.example/b,6`),
  )
  assert.equal(result.data.rows[0].keyword, 'x, "y"')
  assert.equal(result.data.competitors[0].ownMonthlyClicks, null)
  assert.equal(result.data.competitors[0].rivalMonthlyClicks, null)
  assert.equal(result.data.summary.assumptions, false)
})
test('offline exports reject live settings, sensitive URL credentials, invalid dates, CSV ambiguity and inconsistent inputs', async () => {
  for (const id of [links, ranks]) {
    const params = input(id, id === links ? csv : ranking)
    for (const overrides of [
      { allowPaid: true },
      { dryRun: true },
      id === links ? { provider: 'ahrefs' } : { locationCode: 2840 },
      { supplied: { ...params.supplied, observedOn: '2025-10-02' } },
    ]) {
      await assert.rejects(local(id, { ...params, ...overrides }), {
        code: 'INVALID_INPUT',
      })
    }
  }
  for (const bad of [
    csv.replace('nofollow,410', 'nofollow,404'),
    csv.replace('https://d.example', 'https://name:secret@d.example'),
    csv.replace('target_status', 'rel'),
    csv.replace('410', '700'),
    csv.replace('Acme', '"Acme'),
  ]) {
    await assert.rejects(
      local(links, input(links, bad)),
      (e) => e.code === 'INVALID_INPUT' && !e.message.includes('secret'),
    )
  }
  for (const bad of [
    ranking.replace('1000', '999'),
    ranking.replace('2,4\n', '6,4\n'),
    ranking.replace('7,10', '7,101'),
    ranking.replace('c,5,1000', 'c,2,1000'),
    ranking.replace('0,0,0', '0,-1,0'),
  ]) {
    await assert.rejects(local(ranks, input(ranks, bad)), {
      code: 'INVALID_INPUT',
    })
  }
})
test('ten thousand rows retain totals under the report size budget and the next record is rejected', async () => {
  const large = `keyword,url,position\n${Array.from({ length: 5000 }, (_, i) => ['a', 'b'].map((d) => `test${i},https://${d}.example/${'q'.repeat(110)},${d === 'a' ? 5 : 2}`).join('\n')).join('\n')}`
  const r = await local(ranks, input(ranks, large))
  assert.equal(r.data.summary.queries, 5000)
  assert.equal(r.data.competitors[0].sharedKeywords, 5000)
  assert.ok(r.data.rows.length <= 1000)
  assert.equal(r.coverage.status, 'partial')
  assert.ok(encoded(r).length < 2_000_000)
  await assert.rejects(
    local(ranks, input(ranks, `${large}\nmore,https://a.example,2`)),
    { code: 'INVALID_INPUT' },
  )
})
