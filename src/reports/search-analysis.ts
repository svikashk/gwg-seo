import {
  cmp,
  compare,
  ctrCurve,
  group,
  type Row,
  totals,
} from './search-lib.js'
import { round } from './shared.js'

/** Rows at positions 4-10 whose CTR is below the site's median for that position. */
export function quickWins(rows: Row[], minImpressions: number, limit: number) {
  const curve = ctrCurve(rows)
  let uncovered = 0
  const out = []
  for (const r of rows) {
    if (r.impressions < minImpressions || r.position < 4 || r.position > 10.49)
      continue
    const expected = curve.get(Math.round(r.position))
    if (!expected) {
      uncovered++
      continue
    }
    if (r.ctr >= expected.ctr) continue
    out.push({
      query: r.query ?? '',
      page: r.page ?? '',
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: round(r.ctr, 4),
      position: round(r.position, 2),
      siteMedianCtr: round(expected.ctr, 4),
      clickGap: round((expected.ctr - r.ctr) * r.impressions, 1),
    })
  }
  out.sort((a, b) => b.clickGap - a.clickGap || cmp(a.query, b.query))
  return { rows: out.slice(0, limit), total: out.length, curve, uncovered }
}

/** Rows whose CTR falls below factor x the site's median CTR for their position. */
export function ctrGaps(
  rows: Row[],
  minImpressions: number,
  factor: number,
  limit: number,
  maxPosition = 20,
) {
  const curve = ctrCurve(rows)
  let uncovered = 0
  const out = []
  for (const r of rows) {
    if (r.impressions < minImpressions || r.position > maxPosition + 0.49)
      continue
    const expected =
      r.position >= 1 ? curve.get(Math.round(r.position)) : undefined
    if (!expected) {
      uncovered++
      continue
    }
    if (r.ctr >= expected.ctr * factor) continue
    out.push({
      query: r.query ?? '',
      page: r.page ?? '',
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: round(r.ctr, 4),
      position: round(r.position, 2),
      expectedCtr: round(expected.ctr, 4),
      ctrRatio: round(expected.ctr ? r.ctr / expected.ctr : 0, 2),
      clickGap: round((expected.ctr - r.ctr) * r.impressions, 1),
    })
  }
  out.sort((a, b) => b.clickGap - a.clickGap || cmp(a.query, b.query))
  return { rows: out.slice(0, limit), total: out.length, curve, uncovered }
}

/** Queries where two or more pages each hold at least minShare of impressions. */
export function cannibalization(
  rows: Row[],
  minShare: number,
  minImpressions: number,
  limit: number,
) {
  const out = []
  for (const [query, list] of group(rows, (r) => r.query)) {
    const total = list.reduce((s, r) => s + r.impressions, 0)
    if (total < minImpressions) continue
    const pages = list
      .filter((r) => r.impressions / total >= minShare)
      .map((r) => ({
        page: r.page ?? '',
        clicks: r.clicks,
        impressions: r.impressions,
        share: round(r.impressions / total, 3),
        position: round(r.position, 2),
      }))
      .sort((a, b) => b.impressions - a.impressions || cmp(a.page, b.page))
    if (pages.length < 2) continue
    out.push({ query, impressions: total, ...pickTotals(list), pages })
  }
  out.sort((a, b) => b.impressions - a.impressions || cmp(a.query, b.query))
  return { rows: out.slice(0, limit), total: out.length }
}
function pickTotals(list: Row[]) {
  const t = totals(list)
  return { clicks: t.clicks, position: t.position }
}

/** Pages whose clicks fell between windows by both an absolute and relative threshold. */
export function decay(
  before: Row[],
  after: Row[],
  minClickLoss: number,
  minDropPct: number,
  limit: number,
) {
  const comparable = compare(before, after, (r) => r.page)
  const nPages = (rows: Row[]) =>
    new Set(rows.map((r) => r.page).filter(Boolean)).size
  const out = comparable
    .filter(
      (x) =>
        -x.change.clicks >= minClickLoss &&
        x.before.clicks > 0 &&
        ((x.before.clicks - x.after.clicks) / x.before.clicks) * 100 >=
          minDropPct,
    )
    .map((x) => ({
      page: x.key,
      before: x.before,
      after: x.after,
      lostClicks: round(-x.change.clicks, 2),
      dropPct: round(
        ((x.before.clicks - x.after.clicks) / x.before.clicks) * 100,
        1,
      ),
      positionChange: x.change.position,
    }))
    .sort((a, b) => b.lostClicks - a.lostClicks || cmp(a.page, b.page))
  return {
    rows: out.slice(0, limit),
    total: out.length,
    matched: comparable.length,
    previousOnly: nPages(before) - comparable.length,
    currentOnly: nPages(after) - comparable.length,
  }
}

export function strikingDistance(
  rows: Row[],
  minPosition: number,
  maxPosition: number,
  minImpressions: number,
) {
  return rows
    .filter(
      (r) =>
        r.position >= minPosition &&
        r.position <= maxPosition &&
        r.impressions >= minImpressions,
    )
    .map((r) => ({
      query: r.query ?? '',
      page: r.page ?? '',
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: round(r.ctr, 4),
      position: round(r.position, 2),
    }))
    .sort(
      (a, b) =>
        b.impressions - a.impressions ||
        a.position - b.position ||
        cmp(a.query, b.query) ||
        cmp(a.page, b.page),
    )
}
