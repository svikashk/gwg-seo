import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { UrlInspection } from '../google.js'
import { GwgError, webUrl } from '../model.js'
import type { LocalStore } from '../store.js'
import { pathOnly } from './conversions.js'

const digest = (...parts: string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const instant = z.iso.datetime({ offset: true })
const key = z.string().regex(/^[a-f0-9]{64}$/)
const label = z.string().max(240)
const page = z.strictObject({
  target: key,
  crawl: instant,
  latest: instant,
  passing: z.boolean(),
  selected: key.nullable(),
  display: label.nullable(),
})
const review = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{12}$/),
  at: instant,
  url: label,
  before: label,
  after: label,
  previousCrawl: instant,
  currentCrawl: instant,
  hiddenDifference: z.boolean(),
})
const state = z.strictObject({
  scope: key,
  pages: z.array(page).max(200),
  reviews: z.array(review).max(500),
  expired: z.number().int().nonnegative(),
})
type State = z.infer<typeof state>
export type CanonicalReview = z.infer<typeof review>
export type Inspection = Pick<
  UrlInspection,
  'url' | 'verdict' | 'lastCrawlTime' | 'googleCanonical'
>

// Scope the journal to the exact saved project, origin and property. Keep
// query-sensitive equality keys locally, never raw query values or fragments.
export function canonicalScope(project: string, origin: string, site: string) {
  return digest('canonical-watch-v1', project, new URL(origin).origin, site)
}
const filename = (scope: string) => `canon-${scope}`
function display(value: string) {
  const u = new URL(value)
  const path = pathOnly(u.pathname)
  const text = u.origin + (path.startsWith('/') ? path : '/[withheld]')
  return text.length <= 240 ? text : '[URL withheld]'
}
export async function canonicalHistory(
  store: LocalStore,
  scope: string,
): Promise<State> {
  const saved = await store.read<unknown>(filename(scope))
  if (saved === undefined) return { scope, pages: [], reviews: [], expired: 0 }
  const parsed = state.safeParse(saved)
  if (!parsed.success || parsed.data.scope !== scope)
    throw new GwgError(
      'STORE_FORMAT',
      'The local canonical history is invalid or belongs to another property. Restore the matching backup before comparing.',
    )
  return parsed.data
}

export async function trackCanonicals(
  store: LocalStore,
  scope: string,
  targets: string[],
  rows: Inspection[],
  at: string,
) {
  const history = await canonicalHistory(store, scope)
  const ids = new Set(targets.map((u) => digest(u)))
  const pages = new Map(
    history.pages.filter((p) => ids.has(p.target)).map((p) => [p.target, p]),
  )
  const reviews: CanonicalReview[] = []
  const skipped = new Set<string>()
  let baselines = 0,
    compared = 0,
    missing = 0,
    stale = 0,
    interrupted = 0,
    missingPrior = 0,
    unchangedCrawl = 0
  for (const r of rows) {
    const target = digest(r.url)
    if (!ids.has(target) || !['PASS', 'FAIL', 'NEUTRAL'].includes(r.verdict))
      continue
    const prior = pages.get(target)
    const crawl = r.lastCrawlTime
    const ms = Date.parse(crawl)
    const prev = prior ? Date.parse(prior.latest) : null
    let selected: string | undefined
    if (r.verdict === 'PASS' && r.googleCanonical) {
      try {
        // The Google adapter clips fields at 4,096 characters. A clipped
        // address cannot be used as evidence of a new destination.
        if (r.googleCanonical.length < 4096)
          selected = webUrl(r.googleCanonical)
      } catch {}
    }
    if (
      !instant.safeParse(crawl).success ||
      !Number.isFinite(ms) ||
      ms > Date.parse(at) ||
      (prev !== null && ms < prev)
    ) {
      if (!crawl && !prior) {
        missing++
        continue
      }
      stale++
      skipped.add(r.url)
      continue
    }
    if (prior && ms === prev && prior.passing !== (r.verdict === 'PASS')) {
      stale++
      skipped.add(r.url)
      continue
    }
    if (r.verdict === 'PASS' && !selected) {
      // A dated verdict advances the clock even when no selection is
      // supplied. Keep the actual crawl time of the last known selection.
      pages.set(target, {
        target,
        crawl: prior?.crawl ?? crawl,
        latest: crawl,
        passing: true,
        selected: prior?.selected ?? null,
        display: prior?.display ?? null,
      })
      missing++
      if (prior?.selected) missingPrior++
      continue
    }
    const fingerprint = selected ? digest(selected) : null
    if (
      prior &&
      Date.parse(prior.crawl) === ms &&
      (!prior.passing || prior.selected)
    ) {
      if (prior.selected === fingerprint) unchangedCrawl++
      else {
        stale++
        skipped.add(r.url)
      }
      continue
    }
    if (!selected) {
      // A later recovery starts a fresh baseline. It is never compared
      // across a known loss of index status.
      interrupted++
      pages.set(target, {
        target,
        crawl,
        latest: crawl,
        passing: false,
        selected: null,
        display: null,
      })
      continue
    }
    const shown = display(selected)
    if (prior?.selected && prior.display) {
      compared++
      if (prior.selected !== fingerprint) {
        reviews.push({
          id: digest(scope, target, prior.selected, selected, crawl).slice(
            0,
            12,
          ),
          at,
          url: display(r.url),
          before: prior.display,
          after: shown,
          previousCrawl: prior.crawl,
          currentCrawl: crawl,
          hiddenDifference: prior.display === shown,
        })
      }
    } else baselines++
    pages.set(target, {
      target,
      crawl,
      latest: crawl,
      passing: true,
      selected: fingerprint,
      display: shown,
    })
  }
  const all = [...reviews, ...history.reviews]
  const expired = history.expired + Math.max(0, all.length - 500)
  // The baseline and its change events share one atomic local write.
  await store.write(filename(scope), {
    scope,
    pages: [...pages.values()],
    reviews: all.slice(0, 500),
    expired,
  })
  const usable = [...pages.values()].filter((p) => p.selected !== null).length
  return {
    skipped,
    missingPrior,
    watch: {
      retainedSelections: usable,
      baselines,
      compared,
      unchangedCrawl,
      missing,
      stale,
      interrupted,
      reviews,
    },
  }
}
