import { GwgError } from '../model.js'
import { cmp, type Row, tokens } from './search-lib.js'
import { round } from './shared.js'

/**
 * Deterministic topic clustering for Search Console rows.
 *
 * Each query becomes a TF-IDF vector over its own words (weight 1) and the URL
 * path words of its top page (weight 0.5), so queries that land on the same
 * page lean together. Queries are visited by impressions (highest first) and
 * join the most similar existing topic centroid when cosine similarity meets
 * the threshold; otherwise they start a new topic ("leader" clustering). The
 * same input always yields the same topics.
 */
type Vec = Map<string, number>
type QueryAgg = {
  query: string
  clicks: number
  impressions: number
  weighted: number
  pages: Map<string, { clicks: number; impressions: number }>
}

function pathTokens(page: string) {
  try {
    return tokens(decodeURIComponent(new URL(page).pathname))
  } catch {
    return tokens(page)
  }
}
// A homepage is identifiable even without slug words. ID-only routes
// do not describe a subject, so a low fit there is not evidence of a gap.
function descriptive(page: string) {
  try {
    const url = new URL(page)
    const slug = decodeURIComponent(url.pathname)
      .split('/')
      .filter(Boolean)
      .at(-1)
    if (!slug) return !url.search
    return (
      /\p{L}{2}/u.test(slug) &&
      !/^(?:[a-f\d-]{8,}|[a-z]{1,3}[-_]?\d+)$/i.test(slug)
    )
  } catch {
    return false
  }
}
function normalize(v: Vec): Vec {
  let norm = 0
  for (const x of v.values()) norm += x * x
  norm = Math.sqrt(norm)
  if (!norm) return v
  const out: Vec = new Map()
  for (const [k, x] of v) out.set(k, x / norm)
  return out
}
function cosine(a: Vec, b: Vec) {
  let dot = 0,
    na = 0,
    nb = 0
  for (const x of a.values()) na += x * x
  for (const x of b.values()) nb += x * x
  const [small, large] = a.size < b.size ? [a, b] : [b, a]
  for (const [k, x] of small) dot += x * (large.get(k) ?? 0)
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}
function addInto(target: Vec, v: Vec) {
  for (const [k, x] of v) target.set(k, (target.get(k) ?? 0) + x)
}

// Both callers supply a deterministic processing order. Keep the complete
// membership here and apply Search Console's preview limits only in buildTopics.
function groupQueries<T extends { query: string }>(
  queries: T[],
  similarity: number,
  topPage?: (q: T) => string | undefined,
) {
  const docs = queries.map((q) => {
    const page = topPage?.(q)
    return {
      q,
      words: tokens(q.query),
      path: page ? pathTokens(page) : [],
    }
  })
  const df = new Map<string, number>()
  for (const d of docs)
    for (const t of new Set([...d.words, ...d.path]))
      df.set(t, (df.get(t) ?? 0) + 1)
  const n = docs.length
  const idf = (t: string) => Math.log((n + 1) / ((df.get(t) ?? 0) + 1)) + 1

  type Topic = {
    centroid: Vec
    words: Vec
    members: T[]
  }
  const topics: Topic[] = []
  const skipped: T[] = []
  for (const d of docs) {
    const words: Vec = new Map()
    for (const t of d.words) words.set(t, (words.get(t) ?? 0) + idf(t))
    const full: Vec = new Map(words)
    for (const t of d.path) full.set(t, (full.get(t) ?? 0) + 0.5 * idf(t))
    if (!words.size) {
      skipped.push(d.q)
      continue
    }
    const v = normalize(full)
    let best = -1,
      bestScore = 0
    topics.forEach((topic, i) => {
      const s = cosine(v, topic.centroid)
      if (s > bestScore) {
        bestScore = s
        best = i
      }
    })
    const target =
      best >= 0 && bestScore >= similarity ? topics[best] : undefined
    if (target) {
      addInto(target.centroid, v)
      addInto(target.words, normalize(words))
      target.members.push(d.q)
    } else
      topics.push({
        centroid: new Map(v),
        words: normalize(words),
        members: [d.q],
      })
  }
  return { topics, skipped, idf }
}

export function buildTopics(
  rows: Row[],
  options: { similarity: number; maxQueries: number; minImpressions: number },
) {
  const reasons: string[] = []
  const map = new Map<string, QueryAgg>()
  for (const r of rows) {
    const q = r.query ?? ''
    if (!q) continue
    const a = map.get(q) ?? {
      query: q,
      clicks: 0,
      impressions: 0,
      weighted: 0,
      pages: new Map(),
    }
    a.clicks += r.clicks
    a.impressions += r.impressions
    a.weighted += r.position * r.impressions
    if (r.page) {
      const p = a.pages.get(r.page) ?? { clicks: 0, impressions: 0 }
      p.clicks += r.clicks
      p.impressions += r.impressions
      a.pages.set(r.page, p)
    }
    map.set(q, a)
  }
  const all = [...map.values()].sort(
    (a, b) => b.impressions - a.impressions || cmp(a.query, b.query),
  )
  const queries = all.slice(0, options.maxQueries)
  if (all.length > queries.length)
    reasons.push(
      `Clustered the top ${queries.length} of ${all.length} queries by impressions.`,
    )

  const topPage = (q: QueryAgg) =>
    [...q.pages].sort(
      (a, b) => b[1].impressions - a[1].impressions || cmp(a[0], b[0]),
    )[0]?.[0]
  const { topics, skipped, idf } = groupQueries(
    queries,
    options.similarity,
    topPage,
  )
  const unclustered = skipped.length
  if (unclustered)
    reasons.push(
      `${unclustered} queries had no meaningful words after stopword removal and were not clustered.`,
    )

  const pageVec = (page: string) => {
    const v: Vec = new Map()
    for (const t of pathTokens(page)) v.set(t, (v.get(t) ?? 0) + idf(t))
    return v
  }
  let unknownFit = 0
  const out = topics.map((topic) => {
    let clicks = 0,
      impressions = 0,
      weighted = 0
    const pages = new Map<string, { clicks: number; impressions: number }>()
    for (const m of topic.members) {
      clicks += m.clicks
      impressions += m.impressions
      weighted += m.weighted
      for (const [page, pm] of m.pages) {
        const p = pages.get(page) ?? { clicks: 0, impressions: 0 }
        p.clicks += pm.clicks
        p.impressions += pm.impressions
        pages.set(page, p)
      }
    }
    const terms = [...topic.words]
      .sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))
      .slice(0, 5)
      .map(([t]) => t)
    const pageRows = [...pages]
      .map(([page, p]) => ({
        page,
        clicks: round(p.clicks),
        impressions: round(p.impressions),
        share: impressions ? p.impressions / impressions : 0,
        fit: descriptive(page) ? cosine(pageVec(page), topic.words) : null,
      }))
      .sort((a, b) => b.impressions - a.impressions || cmp(a.page, b.page))
    const meaningful = pageRows.filter((p) => p.share >= 0.1)
    const fits = meaningful.flatMap((p) => (p.fit === null ? [] : [p.fit]))
    const bestPageFit =
      fits.length === meaningful.length && fits.length
        ? Math.max(...fits)
        : null
    if (bestPageFit === null) unknownFit++
    const splitPages = pageRows.filter((p) => p.share >= 0.2).length
    const position = round(impressions ? weighted / impressions : 0)
    const flags: string[] = []
    if (impressions >= options.minImpressions) {
      const sizeable = pageRows.filter((p) => p.share >= 0.05)
      if (sizeable.length === 1 && position > 10) flags.push('thin')
      if (
        topic.members.length >= 2 &&
        bestPageFit !== null &&
        bestPageFit < 0.2
      )
        flags.push('no-dedicated-page')
      if (splitPages >= 2) flags.push('split')
    }
    const leader = topic.members[0] as QueryAgg
    return {
      label: leader.query.slice(0, 200),
      terms,
      queryCount: topic.members.length,
      clicks: round(clicks),
      impressions: round(impressions),
      ctr: round(impressions ? clicks / impressions : 0, 4),
      position,
      bestPageFit: bestPageFit === null ? null : round(bestPageFit, 3),
      splitPages,
      pageCount: pageRows.length,
      flags,
      topQueries: topic.members.slice(0, 10).map((m) => ({
        query: m.query.slice(0, 300),
        clicks: round(m.clicks),
        impressions: round(m.impressions),
        position: round(m.impressions ? m.weighted / m.impressions : 0),
      })),
      pages: pageRows.slice(0, 10).map((p) => ({
        ...p,
        share: round(p.share, 5),
        fit: p.fit === null ? null : round(p.fit, 3),
      })),
    }
  })
  if (unknownFit)
    reasons.push(
      `URL fit unknown for ${unknownFit} topic(s). A path is opaque or no page has a 10% share. Check the page text before assessing coverage.`,
    )
  out.sort((a, b) => b.impressions - a.impressions || cmp(a.label, b.label))
  const withIds = out.map((t, i) => ({ id: `t${i + 1}`, ...t }))
  return {
    method: {
      vectors:
        'TF-IDF over query words (weight 1) plus the top page URL path words (weight 0.5); stopwords removed, simple stemming.',
      clustering:
        'Queries by impressions join the most similar topic centroid at or above the similarity threshold, else start a topic.',
      similarity: options.similarity,
      minImpressions: options.minImpressions,
      flags: {
        thin: 'impressions >= minImpressions, one page with 5%+ share, position worse than 10',
        'no-dedicated-page':
          '2+ queries and at least one page with 10%+ share. Each such page has measurable URL-path similarity below 0.2. Verify page content before drawing conclusions.',
        split: '2+ pages each with 20%+ of topic impressions',
      },
    },
    omittedQueries: all.length - queries.length,
    summary: {
      topics: withIds.length,
      queriesClustered: queries.length - unclustered,
      unclustered,
      thin: withIds.filter((t) => t.flags.includes('thin')).length,
      noDedicatedPage: withIds.filter((t) =>
        t.flags.includes('no-dedicated-page'),
      ).length,
      split: withIds.filter((t) => t.flags.includes('split')).length,
    },
    topics: withIds,
    reasons,
  }
}

type KeywordRow = { query: string; volume?: number | null }
type Keyword = { query: string; volume: number | null }

function keywordTotals(members: Keyword[]) {
  let knownVolume = 0,
    missingVolume = 0
  for (const { volume } of members) {
    if (volume === null) missingVolume++
    else knownVolume += volume
  }
  if (!Number.isSafeInteger(knownVolume))
    throw new GwgError(
      'INVALID_INPUT',
      'The sum of the supplied volumes exceeds the safe integer range. Split the list into smaller groups.',
    )
  return {
    knownVolume,
    missingVolume,
    volume: missingVolume ? null : knownVolume,
  }
}

/**
 * Lexical groups for one keyword export. One volume per normalized keyword
 * in a common market and time window. Keep all members, including keywords
 * without a usable word vector. Ranking overlap needs separate evidence.
 */
export function clusterKeywordList(
  rows: readonly KeywordRow[],
  similarity = 0.3,
) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 5000)
    throw new GwgError(
      'INVALID_INPUT',
      'Supply 1 to 5,000 keyword rows at a time.',
    )
  if (!Number.isFinite(similarity) || similarity < 0.1 || similarity > 0.95)
    throw new GwgError('INVALID_INPUT', 'Choose a similarity from 0.1 to 0.95.')

  const distinct = new Map<string, { volume: number | null; row: number }>()
  for (const [index, entry] of rows.entries()) {
    const row = index + 1
    const raw = entry?.query
    const query =
      typeof raw === 'string' && raw.length <= 2000
        ? raw.trim().replace(/\s+/gu, ' ').toLowerCase().normalize('NFC')
        : ''
    if (!query || query.length > 2000 || /[\p{Cc}\p{Cs}]/u.test(query))
      throw new GwgError(
        'INVALID_INPUT',
        `Row ${row} needs a keyword of 1 to 2,000 characters. Check the query column.`,
      )
    const volume = entry.volume ?? null
    if (volume !== null && (!Number.isSafeInteger(volume) || volume < 0))
      throw new GwgError(
        'INVALID_INPUT',
        `Row ${row} needs a nonnegative safe integer volume. Leave an unknown volume blank or use null.`,
      )
    const existing = distinct.get(query)
    if (
      existing &&
      existing.volume !== null &&
      volume !== null &&
      existing.volume !== volume
    )
      throw new GwgError(
        'INVALID_INPUT',
        `Rows ${existing.row} and ${row} give conflicting volumes for the same keyword. Keep one figure for the same market and time period, or split the exports.`,
      )
    if (!existing || (existing.volume === null && volume !== null))
      distinct.set(query, { volume, row })
  }
  const unique = [...distinct]
    .map(([query, { volume }]) => ({ query, volume }))
    .sort(
      (a, b) => (b.volume ?? -1) - (a.volume ?? -1) || cmp(a.query, b.query),
    )
  const totals = keywordTotals(unique)
  const { topics, skipped } = groupQueries(unique, similarity)
  const group = (members: Keyword[], withoutTerms: boolean) => ({
    label: (members[0] as Keyword).query,
    queryCount: members.length,
    ...keywordTotals(members),
    withoutTerms,
    members,
  })
  const clusters = [
    ...topics.map(({ members }) => group(members, false)),
    ...skipped.map((q) => group([q], true)),
  ]
    .sort((a, b) => b.knownVolume - a.knownVolume || cmp(a.label, b.label))
    .map((c, i) => ({ id: `k${i + 1}`, ...c }))
  return {
    method: {
      vectors:
        'TF-IDF over the distinct words in each keyword, with English stopword removal and simple stemming. Review groups against actual search results before merging pages.',
      clustering:
        'Known volumes go first in descending order. Ties and missing values use keyword order. Each keyword joins the nearest centroid if its cosine similarity meets the threshold. Keywords without usable terms stay separate.',
      similarity,
      volumes:
        'Count each lowercased, space-normalized keyword once. A supplied value fills a blank duplicate. A missing volume leaves the total unknown. The known subtotal includes explicit zeros.',
    },
    summary: {
      inputRows: rows.length,
      duplicates: rows.length - unique.length,
      uniqueQueries: unique.length,
      withoutTerms: skipped.length,
      ...totals,
    },
    clusters,
  }
}
