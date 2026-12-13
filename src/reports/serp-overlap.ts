/** Comparable URL: no scheme, www, query, hash or trailing slash; lowercase host. */
export function comparableUrl(value: string): string {
  try {
    const u = new URL(value)
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const path = u.pathname.replace(/\/+$/, '')
    return `${host}${path}`
  } catch {
    return value
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '')
  }
}

export type SerpUrls = { keyword: string; urls: string[] }
export type SerpCluster = {
  primary: string
  keywords: { keyword: string; sharedWithPrimary: number }[]
  /** Representative primary URLs whose selected key occurs under multiple keywords. */
  sharedUrls: { url: string; keywords: number }[]
}

/**
 * Group keywords whose top results overlap. Each keyword with the most
 * qualifying neighbours (ties: more URLs, then alphabetical) becomes a
 * primary and takes every unassigned keyword sharing at least `threshold`
 * URLs with it. Keywords that share fewer URLs with every primary stay alone.
 */
export function clusterBySerp(
  rows: SerpUrls[],
  threshold = 3,
  match: SerpMatch = 'path',
): { clusters: SerpCluster[]; unclustered: string[] } {
  const sets = new Map<string, Set<string>>()
  const original = new Map<string, Map<string, string>>()
  for (const r of rows) {
    if (!r.keyword || sets.has(r.keyword)) continue
    const set = new Set<string>()
    const map = new Map<string, string>()
    for (const u of r.urls) {
      const c = match === 'exact' ? exactUrl(u) : comparableUrl(u)
      if (!c || set.has(c)) continue
      set.add(c)
      map.set(c, u)
    }
    sets.set(r.keyword, set)
    original.set(r.keyword, map)
  }
  const shared = (a: string, b: string) => {
    let n = 0
    const sb = sets.get(b) ?? new Set()
    for (const u of sets.get(a) ?? []) if (sb.has(u)) n++
    return n
  }
  const keywords = [...sets.keys()]
  const degree = new Map(
    keywords.map((k) => [
      k,
      keywords.filter((o) => o !== k && shared(k, o) >= threshold).length,
    ]),
  )
  const order = [...keywords].sort(
    (a, b) =>
      (degree.get(b) ?? 0) - (degree.get(a) ?? 0) ||
      (sets.get(b)?.size ?? 0) - (sets.get(a)?.size ?? 0) ||
      a.localeCompare(b),
  )
  const assigned = new Set<string>()
  const clusters: SerpCluster[] = []
  const unclustered: string[] = []
  for (const primary of order) {
    if (assigned.has(primary)) continue
    const members = order.filter(
      (k) =>
        k !== primary && !assigned.has(k) && shared(primary, k) >= threshold,
    )
    assigned.add(primary)
    if (!members.length) {
      unclustered.push(primary)
      continue
    }
    for (const m of members) assigned.add(m)
    const all = [primary, ...members]
    const map = original.get(primary) ?? new Map()
    const sharedUrls = [...(sets.get(primary) ?? [])]
      .map((u) => ({
        url: map.get(u) ?? u,
        keywords: all.filter((k) => sets.get(k)?.has(u)).length,
      }))
      .filter((x) => x.keywords >= 2)
      .sort((a, b) => b.keywords - a.keywords || a.url.localeCompare(b.url))
    clusters.push({
      primary,
      keywords: [
        { keyword: primary, sharedWithPrimary: sets.get(primary)?.size ?? 0 },
        ...members
          .map((k) => ({ keyword: k, sharedWithPrimary: shared(primary, k) }))
          .sort(
            (a, b) =>
              b.sharedWithPrimary - a.sharedWithPrimary ||
              a.keyword.localeCompare(b.keyword),
          ),
      ],
      sharedUrls,
    })
  }
  clusters.sort(
    (a, b) =>
      b.keywords.length - a.keywords.length ||
      a.primary.localeCompare(b.primary),
  )
  return { clusters, unclustered: unclustered.sort() }
}

type SerpMatch = 'path' | 'exact'

function exactUrl(value: string) {
  const u = new URL(value)
  u.hash = ''
  return u.href
}

export function validSerpKeyword(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    value.trim().length <= 80 &&
    !/[\p{Cc}\p{Cs}]/u.test(value.trim())
  )
}

function validatedUrl(value: unknown): string {
  const reason =
    'Use HTTP(S) result URLs without credentials, up to 2048 characters before and after parsing.'
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !/^https?:\/\/[^/@\\?#\s]+(?:[/?#]|$)/i.test(value.trim()) ||
    /[\p{Cc}\p{Cs}\\]/u.test(value)
  )
    throw new Error(reason)
  let u: URL
  try {
    u = new URL(value)
  } catch {
    throw new Error(reason)
  }
  if (u.username || u.password || u.href.length > 2048) throw new Error(reason)
  u.hash = ''
  return u.href
}

/** Validate supplied observations before either offline analysis or cost preview. */
export function normalizeRankings(rows: SerpUrls[]): SerpUrls[] {
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > 30)
    throw new Error(
      'Supply 2 to 30 distinct keywords with ordered organic results.',
    )
  const seen = new Set<string>()
  const result: SerpUrls[] = []
  for (const row of rows) {
    if (
      !row ||
      !validSerpKeyword(row.keyword) ||
      Object.keys(row).some((k) => k !== 'keyword' && k !== 'urls')
    )
      throw new Error(
        'Use keyword and urls fields only, with a keyword of up to 80 characters.',
      )
    const keyword = row.keyword.trim()
    const key = keyword.toLowerCase().replace(/\s+/gu, ' ')
    if (seen.has(key))
      throw new Error(
        'Provide distinct query labels. Combine repeated observations before comparison.',
      )
    seen.add(key)
    if (!Array.isArray(row.urls) || row.urls.length < 1 || row.urls.length > 10)
      throw new Error(
        'Supply 1 to 10 ranked URLs per keyword in order, best first.',
      )
    result.push({ keyword, urls: Array.from(row.urls, validatedUrl) })
  }
  return result
}

function positions(row: SerpUrls) {
  const path = new Map<string, number>()
  const exact = new Map<string, number>()
  for (const [index, url] of row.urls.entries()) {
    const key = comparableUrl(url)
    if (!path.has(key)) path.set(key, index + 1)
    if (!exact.has(url)) exact.set(url, index + 1)
  }
  return { keyword: row.keyword, path, exact }
}

type Ranked = ReturnType<typeof positions>
function overlap(
  left: Ranked,
  right: Ranked,
  threshold: number,
  match: SerpMatch,
) {
  const pathPositions: [number, number][] = []
  const exactPositions: [number, number][] = []
  const pathOnly = new Set<string>()
  for (const [key, position] of left.path) {
    const other = right.path.get(key)
    if (other !== undefined) {
      pathPositions.push([position, other])
      pathOnly.add(key)
    }
  }
  // A later URL can provide exact evidence even when both first-ranked
  // representatives under the same host and path differ.
  for (const [url, position] of left.exact) {
    const other = right.exact.get(url)
    if (other !== undefined) {
      exactPositions.push([position, other])
      pathOnly.delete(comparableUrl(url))
    }
  }
  return {
    left: left.keyword,
    right: right.keyword,
    pathShared: pathPositions.length,
    exactShared: exactPositions.length,
    pathOnly: pathOnly.size,
    qualifies:
      (match === 'path' ? pathPositions : exactPositions).length >= threshold,
    pathPositions,
    exactPositions,
  }
}

// Internal entry for validated retained responses. Partial provider batches
// can produce zero or one usable keyword even though two were requested.
export function analyzeRankedSample(
  rows: SerpUrls[],
  threshold: number,
  match: SerpMatch,
) {
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 10)
    throw new Error('Choose an integer overlap threshold from 1 to 10.')
  if (match !== 'path' && match !== 'exact')
    throw new Error('Choose path or exact URL matching.')
  const indexed = rows.map(positions)
  const pairs = []
  for (const [i, left] of indexed.entries()) {
    for (const right of indexed.slice(i + 1))
      pairs.push(overlap(left, right, threshold, match))
  }
  const warnings: string[] = []
  const differing = pairs.filter(
    (p) => p.pathOnly > 0 || p.pathShared !== p.exactShared,
  )
  if (differing.length) {
    const flips = differing.filter(({ pathShared, exactShared }) => {
      const passesPath = pathShared >= threshold
      const passesExact = exactShared >= threshold
      return passesPath !== passesExact
    }).length
    warnings.push(
      `Path-only matches or multiple exact URLs under one path affect ${differing.length} of ${pairs.length} pairs. Changing the rule changes ${flips} threshold decisions. Check product parameters and tracking variants before combining pages.`,
    )
  }
  const insufficient = indexed.filter((row) => row[match].size < threshold)
  if (insufficient.length)
    warnings.push(
      `Fewer distinct results than the threshold for ${insufficient.length} of ${rows.length} keywords. Their separation cannot establish different intent.`,
    )
  if (rows.length < 2)
    warnings.push(
      'Fewer than two usable keyword lists were returned. No comparison is available.',
    )
  return {
    match,
    threshold,
    ...clusterBySerp(rows, threshold, match),
    pairs,
    warnings,
  }
}

/** Compare one ordered organic result sample per query, fully offline.
 * Position pairs refer to one-based indexes in the respective URL arrays.
 * The legacy path rule groups variants and the exact rule keeps query strings.
 */
export function analyzeSerpOverlap(
  rankings: SerpUrls[],
  threshold = 3,
  match: SerpMatch = 'path',
) {
  return analyzeRankedSample(normalizeRankings(rankings), threshold, match)
}
