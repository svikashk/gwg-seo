import { tokens } from './deep-site-lib.js'

/**
 * Pure analysis for the research reports: no network, deterministic, so it
 * can run anywhere (CLI, MCP, browser) on data the caller already has.
 */

export {
  clusterBySerp,
  comparableUrl,
  type SerpCluster,
  type SerpUrls,
} from './serp-overlap.js'

export type BriefSource = {
  position: number
  url: string
  title: string
  /** Fetched page data; absent when the page could not be fetched. */
  page?: {
    h1: string[]
    subheadings: string[]
    wordCount: number
    text: string
  }
}
export type BriefSerp = {
  keyword: string
  features: string[]
  peopleAlsoAsk: { question: string; answerUrl: string | null }[]
  relatedSearches: string[]
  aiOverview: {
    present: boolean
    references: { url: string; domain: string; title: string }[]
  }
}

const headingKey = (h: string) =>
  tokens(h)
    .filter((t) => t.length > 2)
    .sort()
    .join(' ')

/** Heuristic intent from keyword wording and SERP features, with the evidence used. */
export function inferIntent(keyword: string, features: string[]) {
  const k = keyword.toLowerCase()
  const f = new Set(features)
  const evidence: string[] = []
  const scores = {
    informational: 0,
    commercial: 0,
    transactional: 0,
    navigational: 0,
    local: 0,
  }
  if (/^(how|what|why|when|who|where|which|can|does|is|are)\b/.test(k)) {
    scores.informational += 2
    evidence.push('keyword starts with a question word')
  }
  if (/\b(guide|tutorial|examples?|meaning|definition|ideas|tips)\b/.test(k)) {
    scores.informational += 1
    evidence.push('keyword contains a learning modifier')
  }
  if (
    /\b(best|top|vs|versus|review|reviews|compare|comparison|alternatives?)\b/.test(
      k,
    )
  ) {
    scores.commercial += 2
    evidence.push('keyword contains a comparison modifier')
  }
  if (
    /\b(buy|price|pricing|cost|cheap|discount|coupon|deal|order|hire|quote)\b/.test(
      k,
    )
  ) {
    scores.transactional += 2
    evidence.push('keyword contains a purchase modifier')
  }
  if (/\b(login|log in|sign in|website|official|app)\b/.test(k)) {
    scores.navigational += 1
    evidence.push('keyword contains a navigation modifier')
  }
  if (
    /\b(near me|nearby|open now)\b/.test(k) ||
    f.has('local_pack') ||
    f.has('map')
  ) {
    scores.local += 2
    evidence.push('local modifier or local pack / map in the SERP')
  }
  for (const [feature, kind, label] of [
    ['people_also_ask', 'informational', 'People Also Ask present'],
    ['featured_snippet', 'informational', 'featured snippet present'],
    ['ai_overview', 'informational', 'AI Overview present'],
    ['shopping', 'transactional', 'shopping results present'],
    ['paid', 'transactional', 'ads present'],
    ['popular_products', 'commercial', 'popular products present'],
  ] as const)
    if (f.has(feature)) {
      scores[kind] += 1
      evidence.push(label)
    }
  const ranked = Object.entries(scores).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  )
  const top = ranked[0] as [string, number]
  return {
    intent: top[1] > 0 ? top[0] : 'unclear',
    scores,
    evidence,
    method:
      'Heuristic from keyword wording and SERP feature types, not a provider intent label.',
  }
}

/**
 * Build a content brief from the live top results and fetched pages. Every
 * element lists the result positions (or SERP block) it came from. Nothing is
 * generated beyond grouping and counting what the sources contain.
 */
export function buildBrief(
  serp: BriefSerp,
  sources: BriefSource[],
  options: { minShare?: number } = {},
) {
  const fetched = sources.filter((s) => s.page)
  const minPages = Math.max(
    2,
    Math.ceil(fetched.length * (options.minShare ?? 0.5)),
  )
  const headingMap = new Map<string, { text: string; positions: Set<number> }>()
  for (const s of fetched)
    for (const h of [...(s.page?.subheadings ?? [])]) {
      const key = headingKey(h)
      if (!key) continue
      const entry = headingMap.get(key) ?? {
        text: h.trim(),
        positions: new Set<number>(),
      }
      entry.positions.add(s.position)
      headingMap.set(key, entry)
    }
  const commonHeadings = [...headingMap.values()]
    .filter((h) => h.positions.size >= 2)
    .map((h) => ({
      heading: h.text,
      sources: [...h.positions].sort((a, b) => a - b),
    }))
    .sort(
      (a, b) =>
        b.sources.length - a.sources.length ||
        a.heading.localeCompare(b.heading),
    )
    .slice(0, 30)
  // Subtopics: heading words shared across pages (looser than exact headings).
  const subtopicMap = new Map<string, Set<number>>()
  for (const s of fetched) {
    const seen = new Set<string>()
    for (const h of s.page?.subheadings ?? [])
      for (const t of tokens(h)) seen.add(t)
    for (const t of seen)
      subtopicMap.set(t, (subtopicMap.get(t) ?? new Set()).add(s.position))
  }
  const keywordTokens = new Set(tokens(serp.keyword))
  const subtopics = [...subtopicMap.entries()]
    .filter(([t, p]) => p.size >= minPages && !keywordTokens.has(t))
    .map(([term, p]) => ({ term, sources: [...p].sort((a, b) => a - b) }))
    .sort(
      (a, b) =>
        b.sources.length - a.sources.length || a.term.localeCompare(b.term),
    )
    .slice(0, 25)
  // Terms used by most results (unigrams and bigrams by document frequency).
  const docFreq = new Map<string, Set<number>>()
  for (const s of fetched) {
    const toks = tokens(s.page?.text ?? '').slice(0, 20000)
    const seen = new Set<string>()
    for (let i = 0; i < toks.length; i++) {
      seen.add(toks[i] as string)
      if (i + 1 < toks.length) seen.add(`${toks[i]} ${toks[i + 1]}`)
    }
    for (const t of seen)
      docFreq.set(t, (docFreq.get(t) ?? new Set()).add(s.position))
  }
  const terms = [...docFreq.entries()]
    .filter(([, p]) => p.size >= minPages && fetched.length >= 2)
    .map(([term, p]) => ({ term, sources: [...p].sort((a, b) => a - b) }))
    .sort(
      (a, b) =>
        b.sources.length - a.sources.length ||
        b.term.split(' ').length - a.term.split(' ').length ||
        a.term.localeCompare(b.term),
    )
    .slice(0, 40)
  const counts = fetched
    .map((s) => ({ position: s.position, words: s.page?.wordCount ?? 0 }))
    .filter((c) => c.words > 0)
    .sort((a, b) => a.words - b.words)
  const median = counts.length
    ? (counts[Math.floor((counts.length - 1) / 2)]?.words ?? 0) +
      (counts.length % 2
        ? 0
        : (counts[Math.floor(counts.length / 2)]?.words ?? 0) -
          (counts[Math.floor((counts.length - 1) / 2)]?.words ?? 0)) /
        2
    : null
  const wordCount = counts.length
    ? {
        min: counts[0]?.words ?? null,
        median: median === null ? null : Math.round(median),
        max: counts[counts.length - 1]?.words ?? null,
        sources: counts.map((c) => c.position).sort((a, b) => a - b),
      }
    : { min: null, median: null, max: null, sources: [] as number[] }
  const intent = inferIntent(serp.keyword, serp.features)
  const outline = [
    {
      level: 'h1',
      text: serp.keyword,
      from: 'target keyword',
      sources: [] as number[],
    },
    ...commonHeadings.slice(0, 8).map((h) => ({
      level: 'h2',
      text: h.heading,
      from: 'common heading in ranking pages',
      sources: h.sources,
    })),
    ...serp.peopleAlsoAsk.slice(0, 6).map((q) => ({
      level: 'h3',
      text: q.question,
      from: 'People Also Ask',
      sources: [] as number[],
    })),
  ]
  return {
    intent,
    commonHeadings,
    subtopics,
    terms,
    wordCount,
    peopleAlsoAsk: serp.peopleAlsoAsk,
    relatedSearches: serp.relatedSearches,
    aiOverview: serp.aiOverview,
    outline,
    sources: sources.map((s) => ({
      position: s.position,
      url: s.url,
      title: s.title,
      fetched: !!s.page,
    })),
  }
}

/** Points of an n x n grid centred on (lat, lng), spaced to span radiusKm each way. */
export function gridPoints(
  lat: number,
  lng: number,
  radiusKm: number,
  size: number,
) {
  const points: { row: number; col: number; lat: number; lng: number }[] = []
  const half = (size - 1) / 2
  const stepKm = size > 1 ? radiusKm / half : 0
  const kmPerDegLat = 111.32
  const kmPerDegLng = 111.32 * Math.cos((lat * Math.PI) / 180)
  for (let r = 0; r < size; r++)
    for (let c = 0; c < size; c++) {
      const dy = (half - r) * stepKm
      const dx = (c - half) * stepKm
      points.push({
        row: r,
        col: c,
        lat: Math.round((lat + dy / kmPerDegLat) * 1e7) / 1e7,
        lng:
          Math.round((lng + (kmPerDegLng ? dx / kmPerDegLng : 0)) * 1e7) / 1e7,
      })
    }
  return points
}
