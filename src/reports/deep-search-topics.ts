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
  const docs = queries.map((q) => {
    const page = topPage(q)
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
    members: QueryAgg[]
  }
  const topics: Topic[] = []
  let unclustered = 0
  for (const d of docs) {
    const words: Vec = new Map()
    for (const t of d.words) words.set(t, (words.get(t) ?? 0) + idf(t))
    const full: Vec = new Map(words)
    for (const t of d.path) full.set(t, (full.get(t) ?? 0) + 0.5 * idf(t))
    if (!words.size) {
      unclustered++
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
      best >= 0 && bestScore >= options.similarity ? topics[best] : undefined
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
  if (unclustered)
    reasons.push(
      `${unclustered} queries had no meaningful words after stopword removal and were not clustered.`,
    )

  const pageVec = (page: string) => {
    const v: Vec = new Map()
    for (const t of pathTokens(page)) v.set(t, (v.get(t) ?? 0) + idf(t))
    return v
  }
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
        share: round(impressions ? p.impressions / impressions : 0, 3),
        fit: round(cosine(pageVec(page), topic.words), 3),
      }))
      .sort((a, b) => b.impressions - a.impressions || cmp(a.page, b.page))
    const meaningful = pageRows.filter((p) => p.share >= 0.1)
    const bestPageFit = Math.max(0, ...meaningful.map((p) => p.fit))
    const position = round(impressions ? weighted / impressions : 0)
    const flags: string[] = []
    if (impressions >= options.minImpressions) {
      const sizeable = pageRows.filter((p) => p.share >= 0.05)
      if (sizeable.length === 1 && position > 10) flags.push('thin')
      if (topic.members.length >= 2 && bestPageFit < 0.2)
        flags.push('no-dedicated-page')
      if (pageRows.filter((p) => p.share >= 0.2).length >= 2)
        flags.push('split')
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
      bestPageFit: round(bestPageFit, 3),
      flags,
      topQueries: topic.members.slice(0, 10).map((m) => ({
        query: m.query.slice(0, 300),
        clicks: round(m.clicks),
        impressions: round(m.impressions),
        position: round(m.impressions ? m.weighted / m.impressions : 0),
      })),
      pages: pageRows.slice(0, 10),
    }
  })
  out.sort((a, b) => b.impressions - a.impressions || cmp(a.label, b.label))
  const withIds = out.map((t, i) => ({ id: `t${i + 1}`, ...t }))
  return {
    method: {
      vectors:
        'TF-IDF over query words (weight 1) plus the top page URL path words (weight 0.5); stopwords removed, simple stemming.',
      clustering:
        'Queries by impressions join the most similar topic centroid at or above the similarity threshold, else start a topic.',
      similarity: options.similarity,
      flags: {
        thin: 'impressions >= minImpressions, one page with 5%+ share, position worse than 10',
        'no-dedicated-page':
          '2+ queries and no page with 10%+ share has URL-path similarity of 0.2 or more to the topic words',
        split: '2+ pages each with 20%+ of topic impressions',
      },
    },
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
