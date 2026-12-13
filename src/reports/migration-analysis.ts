import { GwgError, webUrl } from '../model.js'
import { parseCsv } from './aeo-bing-analysis.js'
import { tokens } from './deep-site-lib.js'
import { cmp } from './search-lib.js'
import { round } from './shared.js'

/*
 * Pure helpers for site migrations: parse a redirect map, compare URLs and
 * topics, and propose a redirect map from old and new URL lists. No network.
 */

export type RedirectRow = { line: number; oldUrl: string; newUrl: string }

const absolute = (v: string) => {
  try {
    return webUrl(v.trim())
  } catch {
    return undefined
  }
}

/**
 * Parse `old_url,new_url` CSV text (header optional; extra columns ignored).
 * Relative new URLs resolve against the old URL. Returns rows and rejected lines.
 */
export function parseRedirectMap(text: string, maxRows = 5000) {
  const rows: RedirectRow[] = []
  const rejected: { line: number; reason: string }[] = []
  const table = parseCsv(text, maxRows + 1)
  let start = 0
  const head = (table[0] ?? []).map((h) => h.trim().toLowerCase())
  let oldCol = 0,
    newCol = 1
  if (head.length && !absolute(head[0] ?? '')) {
    const o = head.findIndex((h) => /^(old|from|source)([ _-]?url)?$/.test(h))
    const n = head.findIndex((h) =>
      /^(new|to|target|destination)([ _-]?url)?$/.test(h),
    )
    if (o >= 0 && n >= 0) {
      start = 1
      oldCol = o
      newCol = n
    }
  }
  const seen = new Set<string>()
  for (let i = start; i < Math.min(table.length, start + maxRows); i++) {
    const r = table[i] ?? []
    const oldUrl = absolute(r[oldCol] ?? '')
    let newUrl: string | undefined
    const target = (r[newCol] ?? '').trim()
    try {
      newUrl =
        oldUrl && target ? absolute(new URL(target, oldUrl).href) : undefined
    } catch {
      newUrl = undefined
    }
    if (!oldUrl || !newUrl) {
      rejected.push({
        line: i + 1,
        reason:
          'needs an absolute HTTP(S) old_url and a valid target without credentials',
      })
      continue
    }
    if (seen.has(oldUrl)) {
      rejected.push({ line: i + 1, reason: 'duplicate old_url' })
      continue
    }
    seen.add(oldUrl)
    rows.push({ line: i + 1, oldUrl, newUrl })
  }
  if (!rows.length && !rejected.length)
    throw new GwgError('INVALID_INPUT', 'The redirect map has no rows.')
  return { rows, rejected, truncated: table.length - start > maxRows }
}

/** Compare URLs ignoring a trailing slash difference and default ports. */
export function sameUrl(a: string, b: string) {
  const norm = (v: string) => {
    try {
      const u = new URL(v)
      u.hash = ''
      return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '') || '/'}${u.search}`
    } catch {
      return v
    }
  }
  return norm(a) === norm(b)
}

/** Share of the old topic's words that survive in the new title and H1. */
export function topicOverlap(oldText: string, newText: string) {
  const before = new Set(tokens(oldText)),
    after = new Set(tokens(newText))
  if (!before.size) return null
  let kept = 0
  for (const t of before) if (after.has(t)) kept++
  return round(kept / before.size, 2)
}

const pathTokens = (u: string) => {
  try {
    const p = new URL(u).pathname.toLowerCase()
    return p
      .split(/[/\-_.]+/)
      .filter((t) => t && !/^(index|html?|php|aspx?)$/.test(t))
  } catch {
    return []
  }
}
const pathOf = (u: string) => {
  try {
    return new URL(u).pathname.replace(/\/+$/, '').toLowerCase() || '/'
  } catch {
    return u
  }
}
const dice = (a: Set<string>, b: Set<string>) => {
  if (!a.size || !b.size) return 0
  let both = 0
  for (const t of a) if (b.has(t)) both++
  return (2 * both) / (a.size + b.size)
}

export type PlanEntry = { url: string; title?: string }
export type PlanOptions = { minScore?: number; limit?: number }

/**
 * Propose a redirect for every old URL: the new URL with the best combined
 * path and title similarity. Many old URLs may share a target. Nothing is
 * applied; low scores go to `unmatchedOld`.
 */
export function planRedirects(
  oldEntries: PlanEntry[],
  newEntries: PlanEntry[],
  options: PlanOptions = {},
) {
  const minScore = options.minScore ?? 0.35
  const prep = (e: PlanEntry) => {
    const url = webUrl(e.url)
    const segs = pathTokens(url)
    const { pathname, search } = new URL(url)
    return {
      ...e,
      url,
      exactKey: pathname + search,
      search,
      tokens: new Set(segs),
      slug: new Set(
        (pathOf(url).split('/').pop() ?? '').split(/[-_.]+/).filter(Boolean),
      ),
      titleTokens: new Set(tokens(e.title ?? '')),
    }
  }
  const olds = oldEntries.map(prep),
    news = newEntries.map(prep)
  // A query may be the entire product identity. Never overwrite a
  // competing destination or case-fold the key for an exact match.
  const byPath = new Map<string, (typeof news)[number] | null>()
  for (const n of news) {
    const prev = byPath.get(n.exactKey)
    byPath.set(n.exactKey, prev === undefined || prev?.url === n.url ? n : null)
  }
  const pairs: {
    oldUrl: string
    newUrl: string
    score: number
    confidence: 'high' | 'medium' | 'low'
    basis: string
  }[] = []
  const unmatchedOld: {
    url: string
    bestScore: number
    ambiguous?: boolean
  }[] = []
  const unchanged: string[] = []
  for (const o of olds) {
    const exact = byPath.get(o.exactKey)
    if (exact === null) {
      unmatchedOld.push({ url: o.url, bestScore: 1, ambiguous: true })
      continue
    }
    if (exact?.url === o.url) {
      unchanged.push(o.url)
      continue
    }
    let tied = false
    let best = exact
      ? { n: exact, score: 1, basis: 'same path and query' }
      : {
          n: undefined as (typeof news)[number] | undefined,
          score: 0,
          basis: '',
        }
    if (!exact)
      for (const n of news) {
        const path = 0.6 * dice(o.tokens, n.tokens) + 0.4 * dice(o.slug, n.slug)
        const hasTitles = o.titleTokens.size > 0 && n.titleTokens.size > 0
        const title = hasTitles ? dice(o.titleTokens, n.titleTokens) : 0
        const changedQuery = o.search !== n.search
        if (changedQuery && title < 0.5) continue
        const raw = hasTitles ? 0.55 * path + 0.45 * title : path
        const review = changedQuery || path === 1
        const score = review ? Math.min(raw, 0.79) : raw
        if (score === best.score && best.n && n.url !== best.n.url) tied = true
        if (score > best.score) {
          tied = false
          best = {
            n,
            score,
            basis:
              (hasTitles
                ? `path ${round(path, 2)}, title ${round(title, 2)}`
                : `path ${round(path, 2)} (no titles)`) +
              (review ? ' (verify path or query change)' : ''),
          }
        }
      }
    if (tied && best.score >= minScore) {
      unmatchedOld.push({
        url: o.url,
        bestScore: round(best.score, 2),
        ambiguous: true,
      })
      continue
    }
    if (!best.n || best.score < minScore) {
      unmatchedOld.push({ url: o.url, bestScore: round(best.score, 2) })
      continue
    }
    pairs.push({
      oldUrl: o.url,
      newUrl: best.n.url,
      score: round(best.score, 2),
      confidence:
        best.score >= 0.8 ? 'high' : best.score >= 0.55 ? 'medium' : 'low',
      basis: best.basis,
    })
  }
  const targeted = new Set([...unchanged, ...pairs.map((p) => p.newUrl)])
  const unmatchedNew = news
    .filter((n) => !targeted.has(n.url))
    .map((n) => n.url)
    .sort(cmp)
  pairs.sort((a, b) => b.score - a.score || cmp(a.oldUrl, b.oldUrl))
  const counts = { high: 0, medium: 0, low: 0 }
  for (const p of pairs) counts[p.confidence]++
  return {
    pairs,
    unchanged,
    counts,
    unmatchedOld: unmatchedOld.sort((a, b) => cmp(a.url, b.url)),
    unmatchedNew,
    csv: [
      'old_url,new_url',
      ...pairs.map((p) => `${csvCell(p.oldUrl)},${csvCell(p.newUrl)}`),
    ].join('\n'),
  }
}

const csvCell = (v: string) =>
  /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
