// Pure computations for browser tools and offline reports. Never fetch a URL
// found in an export. A row number is the one-based data record, excluding headers.
type Row = Record<string, string>
const clean = (s: string | undefined) => (s ?? '').trim().replace(/\s+/g, ' ')
function page(text: string | undefined) {
  let url: URL | undefined
  try {
    if (text) url = new URL(text)
  } catch {}
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.href.length > 4096
  )
    throw Error(
      'Use complete HTTP or HTTPS addresses without credentials, up to 4096 characters.',
    )
  url.hash = ''
  return { host: url.hostname.replace(/^www\./, ''), url: url.href }
}
function integer(
  s: string | undefined,
  min: number,
  max: number,
  name: string,
) {
  if (!s || !/^\d+$/.test(s) || Number(s) < min || Number(s) > max)
    throw Error(`Use a whole number from ${min} to ${max} for ${name}.`)
  return Number(s)
}
function pct(s: string) {
  if (!/^\d+(?:\.\d{1,6})?$/.test(s) || Number(s) > 100)
    throw Error(
      'Use click rates from 0 through 100 with up to six decimal places, without the percent sign.',
    )
  return Number(s)
}
function bound(rows: Row[]) {
  if (!rows.length || rows.length > 10000)
    throw Error('Include 1 to 10,000 data rows.')
}
const rounded = (n: number) => Math.round(n * 100) / 100
type Range = { low: number; high: number }
type Hit = {
  position: number
  url: string
  domain: string
  record: number
  volume: number | null
  ctrLowPct: number | null
  ctrHighPct: number | null
  monthlyClicks: Range | null
}
function hit(r: Row, record: number): Hit {
  const { host: domain, url } = page(r.url)
  const position = integer(r.position, 1, 100000, 'position')
  const volume = clean(r.monthly_volume)
    ? integer(clean(r.monthly_volume), 0, 1_000_000_000, 'monthly_volume')
    : null
  const low = clean(r.ctr_low_pct),
    high = clean(r.ctr_high_pct)
  const ctrLowPct = low ? pct(low) : null,
    ctrHighPct = high ? pct(high) : null
  if (ctrLowPct !== null && ctrHighPct !== null && ctrLowPct > ctrHighPct)
    throw Error('Keep ctr_low_pct at or below ctr_high_pct.')
  return {
    domain,
    url,
    position,
    record,
    volume,
    ctrLowPct,
    ctrHighPct,
    monthlyClicks:
      volume === null || ctrLowPct === null || ctrHighPct === null
        ? null
        : {
            low: (volume * ctrLowPct) / 100,
            high: (volume * ctrHighPct) / 100,
          },
  }
}

export function analyzeRankingRows(owner: string, records: Row[]) {
  bound(records)
  const groups = new Map<string, Map<string, Hit>>()
  const volumes = new Map<string, number>()
  const positions = new Map<string, Hit>()
  let seen = false,
    assumptions = false
  for (const [index, r] of records.entries()) {
    const keyword = clean(r.keyword).toLowerCase()
    if (!keyword || keyword.length > 500)
      throw Error('Include a keyword of up to 500 characters on each row.')
    const row = hit(r, index + 1)
    if (row.domain === owner) seen = true
    if (row.volume !== null) {
      if (volumes.has(keyword) && volumes.get(keyword) !== row.volume)
        throw Error(
          'Use the same monthly_volume for every result of a keyword in one market.',
        )
      volumes.set(keyword, row.volume)
    }
    if (
      row.volume !== null ||
      row.ctrLowPct !== null ||
      row.ctrHighPct !== null
    )
      assumptions = true
    const sites = groups.get(keyword) ?? new Map<string, Hit>()
    const key = JSON.stringify([keyword, row.domain, row.position])
    const old = positions.get(key)
    if (
      old &&
      row.position === old.position &&
      (old.url !== row.url ||
        row.volume !== old.volume ||
        row.ctrLowPct !== old.ctrLowPct ||
        row.ctrHighPct !== old.ctrHighPct)
    )
      throw Error(
        'Resolve conflicting positions or assumptions for the same hostname and query.',
      )
    positions.set(key, row)
    if (row.position < (sites.get(row.domain)?.position ?? Infinity))
      sites.set(row.domain, row)
    groups.set(keyword, sites)
  }
  if (!seen)
    throw Error(
      'Include at least one row from your hostname before comparing competitors.',
    )
  const totals = new Map<
    string,
    {
      domain: string
      queriesFound: number
      sharedKeywords: number
      ahead: number
      ties: number
      pairedEstimates: number
      estimateRecords: number[][]
      own: Range
      rival: Range
    }
  >()
  let ownerKeywords = 0
  const rows = []
  for (const [keyword, sites] of groups) {
    const own = sites.get(owner) ?? null
    if (own) ownerKeywords++
    const rivals = [...sites.values()]
      .filter((s) => s.domain !== owner)
      .sort(
        (a, b) => a.position - b.position || a.domain.localeCompare(b.domain),
      )
    for (const other of rivals) {
      const group = totals.get(other.domain) ?? {
        domain: other.domain,
        queriesFound: 0,
        sharedKeywords: 0,
        ahead: 0,
        ties: 0,
        pairedEstimates: 0,
        estimateRecords: [] as number[][],
        own: { low: 0, high: 0 },
        rival: { low: 0, high: 0 },
      }
      group.queriesFound++
      if (own) {
        group.sharedKeywords++
        if (own.position > other.position) group.ahead++
        if (own.position === other.position) group.ties++
        if (
          own.position !== other.position &&
          own.monthlyClicks &&
          other.monthlyClicks
        ) {
          group.pairedEstimates++
          group.estimateRecords.push([own.record, other.record])
          for (const key of ['low', 'high'] as const) {
            group.own[key] += own.monthlyClicks[key]
            group.rival[key] += other.monthlyClicks[key]
          }
        }
      }
      totals.set(other.domain, group)
    }
    const best = rivals[0]
    if (!best) continue
    const gap = own ? own.position - best.position : null
    rows.push({
      keyword,
      own,
      best,
      rivalHosts: rivals.length,
      gap,
      action:
        gap === null
          ? 'Confirm your missing row'
          : gap > 0
            ? 'Compare page intent'
            : gap === 0
              ? 'Check tie or mixed market'
              : 'Review your leading page',
    })
  }
  const range = (n: number, r: Range) =>
    n ? { low: rounded(r.low), high: rounded(r.high) } : null
  const competitors = [...totals.values()]
    .map(({ own, rival, ...g }) => ({
      ...g,
      ownMonthlyClicks: range(g.pairedEstimates, own),
      rivalMonthlyClicks: range(g.pairedEstimates, rival),
    }))
    .sort(
      (a, b) =>
        b.sharedKeywords - a.sharedKeywords ||
        b.queriesFound - a.queriesFound ||
        a.domain.localeCompare(b.domain),
    )
  rows.sort(
    (a, b) => b.rivalHosts - a.rivalHosts || a.best.position - b.best.position,
  )
  return {
    summary: {
      queries: groups.size,
      ownerKeywords,
      withRivals: rows.length,
      missingOwner: rows.filter((r) => !r.own).length,
      assumptions,
      competitors: competitors.length,
    },
    rows,
    competitors,
  }
}

function linkGroup(example: string) {
  return {
    example,
    own: new Set<string>(),
    ownRecord: new Map<string, number>(),
    rivals: new Set<string>(),
    links: new Set<string>(),
    anchors: new Set<string>(),
    restricted: 0,
    unknown: 0,
    sources: new Set<string>(),
    anchorPages: new Map<string, Set<string>>(),
  }
}
type SuppliedRating = {
  metric: 'ahrefs_dr' | 'semrush_as'
  value: number
  date: string
  record: number
}

// Scope the measurement to the referring host. Check repeated observations
// before discarding duplicate links, which can still carry conflicting data.
function readRating(r: Row, host: string, record: number, through: string) {
  const dr = clean(r.ahrefs_dr)
  const score = clean(r.semrush_as)
  const date = clean(r.rating_date)
  const reported = clean(r.rating_host)
    .toLowerCase()
    .replace(/^www\./, '')
  if (!dr && !score && !clean(r.rating_host) && !date) return null
  if (reported !== host)
    throw Error(
      `On data row ${record}, rating_host must be the exact source hostname. Keep subdomains separate and omit URLs and ports.`,
    )
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date ||
    date > through ||
    date.startsWith('0000')
  )
    throw Error(
      `Use a real YYYY-MM-DD rating_date through ${through} on data row ${record}.`,
    )
  if (Boolean(dr) === Boolean(score))
    throw Error(
      `Supply one of ahrefs_dr or semrush_as on data row ${record}. For a missing rating, leave all rating fields empty.`,
    )
  const raw = dr || score
  const metric = dr ? 'ahrefs_dr' : 'semrush_as'
  const min = dr ? 0 : 1
  if (
    !/^\d{1,3}(?:\.\d{1,6})?$/.test(raw) ||
    Number(raw) < min ||
    Number(raw) > 100
  )
    throw Error(
      `Use a value from ${min} to 100 with up to six decimal places for ${metric} on data row ${record}.`,
    )
  return { metric, date, value: Number(raw), record } satisfies SuppliedRating
}

function ratingRange(rows: { suppliedRating?: SuppliedRating | null }[]) {
  const values = rows.flatMap((d) =>
    d.suppliedRating ? [d.suppliedRating.value] : [],
  )
  return {
    hosts: rows.length,
    rated: values.length,
    low: values.length ? Math.min(...values) : null,
    high: values.length ? Math.max(...values) : null,
  }
}

export function analyzeLinkRows(
  owner: string,
  records: Row[],
  through = new Date().toISOString().slice(0, 10),
) {
  const ratings = new Map<string, SuppliedRating>()
  let first: SuppliedRating | undefined
  bound(records)
  const groups = new Map<string, ReturnType<typeof linkGroup>>()
  const statuses = new Map<string, number>()
  const owned = new Set<string>()
  let excluded = 0,
    duplicates = 0
  for (const [i, r] of records.entries()) {
    const from = page(r.source),
      to = page(r.target)
    if (from.host === to.host || from.host === owner) {
      excluded++
      continue
    }
    const rating = readRating(r, from.host, i + 1, through)
    if (rating) {
      first ??= rating
      if (rating.metric !== first.metric || rating.date !== first.date)
        throw Error(
          `Use one rating metric and date per file. Separate data rows ${first.record} and ${rating.record} into different exports.`,
        )
      const previous = ratings.get(from.host)
      if (previous && previous.value !== rating.value)
        throw Error(
          `Resolve conflicting ratings for the same source host on data rows ${previous.record} and ${rating.record}.`,
        )
      if (!previous) ratings.set(from.host, rating)
    }
    const status = clean(r.target_status)
    if (status) {
      const value = integer(status, 100, 599, 'target_status')
      if (statuses.has(to.url) && statuses.get(to.url) !== value)
        throw Error(
          'Resolve conflicting target_status values for the same URL before comparing links.',
        )
      statuses.set(to.url, value)
    }
    const group = groups.get(from.host) ?? linkGroup(from.url)
    const rel = clean(r.rel).toLowerCase()
    const anchor = clean(r.anchor)
    if (anchor.length > 1024 || rel.length > 256)
      throw Error(
        `Limit anchor text to 1024 characters and rel to 256 on data row ${i + 1}.`,
      )
    const key = JSON.stringify([from.url, to.url, anchor, rel])
    if (group.links.has(key)) {
      duplicates++
      continue
    }
    group.links.add(key)
    group.sources.add(from.url)
    if (to.host === owner) {
      owned.add(to.url)
      group.own.add(to.url)
      if (!group.ownRecord.has(to.url)) group.ownRecord.set(to.url, i + 1)
      if (anchor) {
        const label = anchor.toLowerCase()
        const pages = group.anchorPages.get(label) ?? new Set<string>()
        pages.add(from.url)
        group.anchorPages.set(label, pages)
      }
    } else group.rivals.add(to.host)
    if (anchor) group.anchors.add(anchor)
    if (
      rel
        .split(/[\s,]+/)
        .some((x) => ['nofollow', 'ugc', 'sponsored'].includes(x))
    )
      group.restricted++
    else if (!['follow', 'dofollow', 'none'].includes(rel)) group.unknown++
    groups.set(from.host, group)
  }
  if (!owned.size)
    throw Error(
      'Include a backlink to your selected site. Without that control a competitor-only export can look like a gap.',
    )
  const broken = (url: string) => [404, 410].includes(statuses.get(url) ?? 0)
  const domains = [...groups]
    .map(([domain, g]) => {
      const targets = [...g.own]
      const errors = targets.filter(broken)
      const repeated = [...g.anchorPages]
        .filter(([, s]) => s.size > 1)
        .sort((a, b) => b[1].size - a[1].size)[0]
      return {
        domain,
        ...(first ? { suppliedRating: ratings.get(domain) ?? null } : {}),
        links: g.links.size,
        sourcePages: g.sources.size,
        ownTargets: g.own.size,
        rivalHosts: g.rivals.size,
        restricted: g.restricted,
        unknownRel: g.unknown,
        anchors: [...g.anchors].slice(0, 3),
        example: g.example,
        decision: g.own.size
          ? g.rivals.size
            ? 'Shared source'
            : 'Own source'
          : 'Check missing link',
        knownOwnStatuses: targets.filter((t) => statuses.has(t)).length,
        errorTargets: errors.length,
        exampleError: errors[0] ?? null,
        errorRecord: errors[0] ? g.ownRecord.get(errors[0]) : null,
        repeatedAnchor: repeated
          ? { anchor: repeated[0], pages: repeated[1].size }
          : null,
        nextCheck: errors.length
          ? 'Recheck the reported 404 or 410 and the source link.'
          : repeated
            ? 'Check whether the repeated anchor belongs to one template.'
            : !g.own.size
              ? 'Verify the source and the scope of your export before outreach.'
              : 'Inspect context on the source page.',
      }
    })
    .sort((a, b) => b.rivalHosts - a.rivalHosts || b.links - a.links)
  return {
    summary: {
      referringHosts: domains.length,
      ...(first
        ? {
            ratings: {
              metric: first.metric,
              date: first.date,
              ratedHosts: ratings.size,
              missingHosts: domains.length - ratings.size,
              own: ratingRange(domains.filter((d) => d.ownTargets > 0)),
              rivalOnly: ratingRange(domains.filter((d) => d.ownTargets === 0)),
            },
          }
        : {}),
      candidateGaps: domains.filter((d) => !d.ownTargets).length,
      multipleRivals: domains.filter((d) => d.rivalHosts > 1).length,
      ownTargets: owned.size,
      knownOwnStatuses: [...owned].filter((t) => statuses.has(t)).length,
      errorTargets: [...owned].filter(broken).length,
      repeatedAnchorHosts: domains.filter((d) => d.repeatedAnchor).length,
      excluded,
      duplicates,
    },
    domains,
  }
}

// Single-line CSV or TSV. Keep empty trailing fields (an unknown rel is
// especially common). Never accept a stray quote as an implicit column shift.
export function parseObservationRows(text: string, required: string[]) {
  if (typeof text !== 'string' || !text.trim() || text.length > 2_000_000)
    throw Error('Supply an export of up to two million characters.')
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/, 10003)
  if (lines.length > 10002)
    throw Error('Use a header and at most 10,000 data rows.')
  const sep = lines[0]?.includes('\t') ? '\t' : ','
  const rows: Row[] = []
  let fields: string[] = []
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    const invalid = () =>
      Error(
        `Check separators, double quotes and line length on line ${index + 1}. Keep each record on one line.`,
      )
    if (line.length > 16000 || line.includes('\r')) throw invalid()
    const cells: string[] = []
    let cell = '',
      quoted = false,
      closed = false
    for (let j = 0; j < line.length; j++) {
      const c = line[j]
      if (quoted) {
        if (c !== '"') cell += c
        else if (line[j + 1] === '"') {
          cell += '"'
          j++
        } else {
          quoted = false
          closed = true
        }
      } else if (c === sep) {
        if (cells.length >= 63) throw invalid()
        cells.push(cell.trim())
        cell = ''
        closed = false
      } else if (c === '"') {
        if (cell.trim() || closed) throw invalid()
        quoted = true
      } else if (closed && c !== ' ') throw invalid()
      else cell += c
    }
    if (quoted) throw invalid()
    cells.push(cell.trim())
    if (!fields.length) {
      fields = cells.map((v) => v.toLowerCase())
      if (
        fields.includes('') ||
        new Set(fields).size !== fields.length ||
        required.some((k) => !fields.includes(k))
      )
        throw Error(`Use unique column names including ${required.join(', ')}.`)
    } else {
      if (cells.length !== fields.length) throw invalid()
      rows.push(Object.fromEntries(fields.map((f, i) => [f, cells[i] ?? ''])))
    }
  }
  bound(rows)
  return rows
}

export { page as observationPage }
