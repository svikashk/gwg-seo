import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from 'csv-parse/sync'
import { renderReport, reviewCruxExport } from '../dist/index.js'
import { briefReport } from '../dist/report-brief.js'

const day = (n) =>
  new Date(Date.UTC(2026, 10, 28 + n)).toISOString().slice(0, 10)
function example() {
  const selected = ['boots', 'hats', 'bags', 'jeans'].map((item) => ({
    url: `https://outfitters.example/shop/${item}`,
    template: '/shop/*',
  }))
  const pages = selected.map((item, i) => {
    if (i === 3) return { ...item, state: 'failed', reason: 'Request failed' }
    const periods = [-28, -21, -14, -7, 0].map((n) => ({
      start: day(n - 27),
      end: day(n),
    }))
    const metrics = ['LCP', 'INP', 'CLS'].map((name, k) => ({
      name,
      series: periods.map(({ end }, j) => ({
        end,
        p75:
          j === 4
            ? [
                [4200, 300, 0],
                [3100, null, 0.101],
                [2500, 200, 0],
              ][i][k]
            : [2500, 180, 0.1][k],
      })),
    }))
    return { ...item, periods, metrics, state: 'observed' }
  })
  return {
    id: 'site.cwv-history',
    generatedAt: '2026-12-12T12:00:00Z',
    data: {
      pages,
      sample: {
        mode: 'measure',
        digest: 'x'.repeat(64),
        selected,
        limits: { formFactor: 'PHONE' },
        estimatedUsdMax: 0,
        maxRequests: 4,
      },
      formFactor: 'PHONE',
      requests: 4,
    },
    coverage: { status: 'partial', reasons: ['Provider failure.'] },
    findings: [],
  }
}
test('CrUX export review verifies sample identity and ignores supplied conclusions', () => {
  const r = example()
  r.data.analysis = { rows: [{ status: 'good' }] }
  const a = reviewCruxExport(r)
  assert.deepEqual(
    a.rows.map((r) => r.status),
    ['poor', 'insufficient', 'good', 'failed'],
  )
  assert.equal(a.groups[0].regressed, 2)
  assert.equal(a.checks[0].metric, 'LCP')
  assert.equal(a.checks[0].affected, 2)
  assert.equal(a.checks[0].observed, 3)
  assert.equal(a.checks[0].exampleP75, 4200)
  assert.equal(a.checks[1].observed, 2)
  for (const mutate of [
    (d) => {
      d.sample.mode = 'preview'
    },
    (d) => {
      d.formFactor = 'DESKTOP'
    },
    (d) => {
      d.pages[0].target = { origin: 'https://outfitters.example' }
    },
    (d) => {
      d.pages[0].metrics[0].series[1].p75 = '0'
    },
    (d) => {
      d.pages[0].metrics[0].series[0].end = day(-7)
    },
    (d) => {
      d.pages[0].periods[0].start = day(-54)
    },
    (d) => {
      d.pages[0].metrics.push(d.pages[0].metrics[0])
    },
    (d) => {
      d.pages.reverse()
    },
    (d) => {
      d.sample.selected[0].url = d.pages[0].url = d.pages[1].url
    },
    (d) => {
      d.sample.selected[0].url = d.pages[0].url =
        'https://elsewhere.example/shop/boots'
    },
    (d) => {
      d.sample.selected[0].url = d.pages[0].url += '?token=no'
    },
    (d) => {
      d.sample.selected[0].template = d.pages[0].template = '/sale/*'
    },
    (d) => {
      d.pages[0].state = 'unavailable'
    },
    (d) => {
      d.pages[0].metrics[2].series[1].p75 = -0.001
    },
  ]) {
    const invalid = structuredClone(r)
    mutate(invalid.data)
    assert.throws(() => reviewCruxExport(invalid))
  }
})
test('CrUX review separates missing comparison histories, incomplete current values and no observations', () => {
  const r = example()
  for (const p of r.data.pages.slice(0, 3)) {
    p.periods.shift()
    for (const m of p.metrics) m.series.shift()
  }
  const a = reviewCruxExport(r)
  assert.deepEqual(a.rows[0].comparable, [])
  assert.deepEqual(a.rows[0].regressed, [])
  assert.equal(a.rows[0].status, 'poor')
  r.data.pages = r.data.sample.selected.map((s) => ({
    ...s,
    state: 'unavailable',
  }))
  const empty = reviewCruxExport(r)
  assert.equal(empty.end, null)
  assert.equal(empty.checks.length, 0)
  assert.equal(empty.groups[0].assessed, 0)
})
test('CrUX CSV, Markdown, HTML and brief return dated evidence and protect confirmation in brief', () => {
  const r = example()
  r.data.analysis = reviewCruxExport(r)
  const csv = parse(renderReport(r, 'csv'), { columns: true })
  assert.equal(csv.length, 4)
  assert.equal(csv[0].lcpMs, '4200')
  assert.equal(csv[0].cls, '0')
  assert.equal(csv[1].inpMs, '')
  assert.equal(csv[1].end, day(0))
  assert.equal(csv[3].reason, 'Request failed')
  for (const format of ['html', 'markdown'])
    assert.match(renderReport(r, format), /2 of 3 measured pages/)
  const brief = briefReport(r)
  assert.ok(!JSON.stringify(brief).includes(r.data.sample.digest))
  assert.equal(
    brief.evidence.find((r) => r.ref === '/data/analysis/checks/0').value
      .exampleP75,
    4200,
  )
})
