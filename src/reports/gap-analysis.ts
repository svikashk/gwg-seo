// Shared by the offline provider path and browser. All evidence comes from
// the supplied table. Never fetch a URL or infer a source's independence.
import { observationPage, parseObservationRows } from './export-analysis.js'

type Kind = 'keywords' | 'links'
type Review = { label: string; date: string; note: string; record: number }
type Entry = {
  key: string
  rivals: Set<string>
  pages: Set<string>
  example: string
  record: number
  position: number | null
  reviews: Review[]
}
type Dataset = {
  name: string
  records: number
  excluded: number
  owners: Map<string, number>
  rivals: Set<string>
  entries: Map<string, Entry>
}
const text = (v?: string) => (v ?? '').trim().replace(/\s+/g, ' ')
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const day = (raw: string, through: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(raw) &&
  raw >= '0001-01-01' &&
  raw <= through &&
  Number.isFinite(Date.parse(raw)) &&
  new Date(raw).toISOString().slice(0, 10) === raw
function reviewRow(
  r: Record<string, string>,
  date: string,
  through: string,
  record: number,
) {
  const label = text(r.relevance).toLowerCase()
  const checked = text(r.reviewed_on)
  const note = text(r.review_note)
  if (!label && !checked && !note) return
  if (
    !['relevant', 'irrelevant', 'uncertain'].includes(label) ||
    !day(checked, through) ||
    checked < date ||
    !note ||
    note.length > 240
  )
    throw Error(
      `Data row ${record} needs relevance (relevant, irrelevant or uncertain), reviewed_on between observed_on and today, and a review_note of 1 to 240 characters. Leave all three empty for unchecked prospects.`,
    )
  return { label, date: checked, note, record }
}
function compare(a: Entry, b: Entry) {
  return (
    b.rivals.size - a.rivals.size ||
    (a.position === null
      ? b.pages.size - a.pages.size
      : a.position - (b.position ?? Infinity)) ||
    order(a.key, b.key)
  )
}
const rankRule = {
  keywords:
    'Within each dataset, order by distinct rivals, then best position, then keyword.',
  links:
    'Within each dataset, order by distinct rivals, then distinct source pages, then referring host.',
}
export function compareGapExports(
  kind: Kind,
  owner: string,
  competitors: string[],
  csv: string,
  minimum = 1,
  through = new Date().toISOString().slice(0, 10),
) {
  if (
    !competitors.length ||
    competitors.length > 5 ||
    new Set(competitors).size !== competitors.length ||
    competitors.includes(owner) ||
    minimum < 1 ||
    minimum > competitors.length ||
    !Number.isInteger(minimum)
  )
    throw Error(
      'Use one to five distinct rival hosts and a matching minimum. Omit your own host.',
    )
  const links = kind === 'links'
  const input = parseObservationRows(csv, [
    'dataset',
    'observed_on',
    ...(links
      ? ['source', 'target', 'anchor', 'rel']
      : ['market', 'keyword', 'url', 'position']),
  ])
  const datasets = new Map<string, Dataset>()
  let observedOn = '',
    market = ''
  for (const [i, r] of input.entries()) {
    const record = i + 1
    const name = text(r.dataset)
    const date = text(r.observed_on)
    const region = text(r.market)
    if (!name || name.length > 60)
      throw Error(
        `Use a dataset label of 1 to 60 characters on data row ${record}.`,
      )
    if (!day(date, through) || (observedOn && date !== observedOn))
      throw Error(
        'Use one observed_on date in YYYY-MM-DD through today (UTC) for every dataset.',
      )
    observedOn = date
    if (!links) {
      if (!region || region.length > 120 || (market && region !== market))
        throw Error(
          'Use the same market label (engine, location, language and device) in 1 to 120 characters on every row.',
        )
      market = region
    }
    const id = name.toLowerCase()
    let dataset = datasets.get(id)
    if (!dataset) {
      if (datasets.size >= 5) throw Error('Compare up to five named datasets.')
      dataset = {
        name,
        records: 0,
        excluded: 0,
        owners: new Map(),
        rivals: new Set(),
        entries: new Map(),
      }
      datasets.set(id, dataset)
    }
    dataset.records++
    const target = observationPage(links ? r.target : r.url)
    const source = links ? observationPage(r.source) : target
    if (target.host !== owner && !competitors.includes(target.host))
      throw Error(
        `Data row ${record} falls outside the selected target and competitor hosts. Check the hostname or remove the unrelated record.`,
      )
    if (source.url.length > 1024)
      throw Error(
        `Shorten the evidence URL to 1024 characters or fewer on data row ${record}.`,
      )
    const review = links ? reviewRow(r, date, through, record) : undefined
    if (links && (source.host === target.host || source.host === owner)) {
      dataset.excluded++
      continue
    }
    const key = links ? source.host : text(r.keyword).toLowerCase()
    if (!key || key.length > 500)
      throw Error(
        `Supply a keyword of 1 to 500 characters on data row ${record}.`,
      )
    const position = links ? null : Number(r.position)
    if (
      !links &&
      (!/^\d+$/.test(r.position ?? '') || !position || position > 100000)
    )
      throw Error(
        `Use a whole organic position between 1 and 100000 on data row ${record}.`,
      )
    if (target.host === owner) {
      if (!dataset.owners.has(key)) dataset.owners.set(key, record)
      continue
    }
    dataset.rivals.add(target.host)
    let entry = dataset.entries.get(key)
    if (!entry) {
      entry = {
        key,
        rivals: new Set(),
        pages: new Set(),
        example: source.url,
        record,
        position,
        reviews: [],
      }
      dataset.entries.set(key, entry)
    }
    if (
      (position ?? 0) < (entry.position ?? 0) ||
      (position === entry.position && source.url < entry.example)
    ) {
      entry.example = source.url
      entry.record = record
      entry.position = position
    }
    entry.rivals.add(target.host)
    entry.pages.add(source.url)
    if (review) entry.reviews.push(review)
  }

  const lists = [...datasets.values()]
    .sort((a, b) => order(a.name, b.name))
    .map((d) => {
      if (!d.owners.size || !d.rivals.size)
        throw Error(
          `Include at least one owner and one rival observation in every dataset. Check ${d.name} before claiming any gap.`,
        )
      const ranked = [...d.entries.values()]
        .filter((e) => !d.owners.has(e.key) && e.rivals.size >= minimum)
        .sort(compare)
      const top = new Map(
        ranked.slice(0, 100).map((e, i) => [e.key, { entry: e, rank: i + 1 }]),
      )
      return {
        d,
        top,
        eligible: ranked.length,
        missing: competitors.filter((host) => !d.rivals.has(host)),
      }
    })
  const keys = new Set(lists.flatMap((s) => [...s.top.keys()]))
  const sources = lists.map(({ d, top, eligible, missing }) => ({
    dataset: d.name,
    records: d.records,
    excluded: d.excluded,
    ownerKeys: d.owners.size,
    missingCompetitors: missing,
    eligible,
    topCount: top.size,
    unique: [...top.keys()].filter((k) =>
      lists.every((s) => s.d === d || !s.top.has(k)),
    ).length,
    unionShare: keys.size ? top.size / keys.size : null,
  }))
  const overlaps = lists.flatMap((a, i) =>
    lists.slice(i + 1).map((b) => {
      const intersection = [...a.top.keys()].filter((k) => b.top.has(k)).length
      const union = a.top.size + b.top.size - intersection
      const comparable = !a.missing.length && !b.missing.length
      return {
        left: a.d.name,
        right: b.d.name,
        intersection,
        union,
        comparable,
        jaccard: union && comparable ? intersection / union : null,
      }
    }),
  )
  const conflicts = []
  const rows = []
  for (const key of keys) {
    const hits = lists.flatMap((s) => {
      const hit = s.top.get(key)
      return hit ? [{ dataset: s.d.name, ...hit }] : []
    })
    const labels = hits.map((h) => h.dataset)
    const ownerEvidence = lists.flatMap((s) => {
      const record = s.d.owners.get(key)
      return record ? [{ dataset: s.d.name, record }] : []
    })
    if (ownerEvidence.length) {
      conflicts.push({
        key,
        datasets: labels,
        candidateRecord: hits[0]?.entry.record,
        ownerEvidence,
      })
      continue
    }
    const best = hits
      .slice()
      .sort(
        (a, b) => compare(a.entry, b.entry) || order(a.dataset, b.dataset),
      )[0]
    if (!best) continue
    // A manual review can disagree even if a publisher fell below the
    // other export's top 100. Consider all labelled rows for this host.
    const checks = lists.flatMap(({ d }) => d.entries.get(key)?.reviews ?? [])
    const check = checks[0]
    const disputed = checks.some((c) => c.label !== check?.label)
    rows.push({
      key,
      datasets: labels,
      competitors: [
        ...new Set(hits.flatMap((h) => [...h.entry.rivals])),
      ].sort(),
      example: best.entry.example,
      record: best.entry.record,
      evidence: hits.map((h) => ({
        dataset: h.dataset,
        rank: h.rank,
        record: h.entry.record,
      })),
      ...(links
        ? {
            relevance: disputed ? 'disputed' : (check?.label ?? null),
            reviewRecord: disputed ? null : (check?.record ?? null),
            reviewedOn: disputed ? null : (check?.date ?? null),
            reviewNote: disputed ? null : (check?.note ?? null),
            ...(disputed
              ? {
                  disputedRecords: [
                    check?.record,
                    checks.find((c) => c.label !== check?.label)?.record,
                  ],
                }
              : {}),
          }
        : { position: best.entry.position }),
    })
  }
  const rankedRows = rows.sort(
    (a, b) =>
      b.datasets.length - a.datasets.length ||
      b.competitors.length - a.competitors.length ||
      order(a.key, b.key),
  )
  const labelled = (value: string) =>
    rankedRows.filter((r) => 'relevance' in r && r.relevance === value).length
  const reviewed =
    labelled('relevant') + labelled('irrelevant') + labelled('uncertain')
  const summary = {
    observedOn,
    market: market || null,
    datasets: lists.length,
    top: 100,
    unionSize: keys.size,
    candidates: rows.length,
    contradictions: conflicts.length,
    shared: rows.filter((r) => r.datasets.length > 1).length,
    ...(links
      ? {
          reviewed,
          relevant: labelled('relevant'),
          irrelevant: labelled('irrelevant'),
          uncertain: labelled('uncertain'),
          disputed: labelled('disputed'),
          unreviewed: rows.length - reviewed - labelled('disputed'),
        }
      : {}),
  }
  const gaps = []
  if (lists.length < 2)
    gaps.push('Supply a second independent dataset to measure overlap.')
  if (lists.some((s) => s.missing.length))
    gaps.push(
      'Some rivals have no observations. Overlap ratios involving those datasets are withheld.',
    )
  if (lists.some((s) => s.eligible > 100))
    gaps.push(
      'Each top list stops at 100 distinct keys. The union excludes candidates outside every top list.',
    )
  if (conflicts.length)
    gaps.push(
      'Another dataset contains owner evidence for some keys. Check the excluded records before acting.',
    )
  if (links && labelled('disputed'))
    gaps.push(
      'Relevance labels disagree for some hosts. Recheck the cited rows.',
    )
  const notes = [
    rankRule[kind],
    'The union combines these top lists before excluding any additional keys observed for the owner. Grouping ignores www and keeps subdomains separate. Record numbers start at one after the header.',
    'The overlap fraction is the number in both top lists divided by the number in either. An empty union has no fraction. The final list favors wider dataset support, then more rivals, then the key.',
    'Dataset labels, coverage and independence are unverified. Agreement cannot establish completeness. Check missing owner observations before creating content or contacting a publisher.',
    ...(links
      ? [
          'Relevance is supplied by the reviewer. No source page was fetched or verified. Conflicting labels stay disputed.',
        ]
      : []),
  ]
  return { summary, sources, overlaps, rows, conflicts, gaps, notes }
}
