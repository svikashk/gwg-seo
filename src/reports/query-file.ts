import {
  type Audience,
  CLASSIFIER_DEFAULTS,
  type ClassifierOptions,
  classifyQuery,
} from './deep-search-classify.js'
import { observationPage, parseObservationRows } from './export-analysis.js'

type Counts = {
  clicks: number | null
  impressions: number | null
  volume: number | null
}
type Input = Counts & { record: number; query: string; pairs: number }
type Options = ClassifierOptions & { includeQueries?: boolean }

export function queryThresholds(options: ClassifierOptions) {
  const agentThreshold =
    options.agentThreshold ?? CLASSIFIER_DEFAULTS.agentThreshold
  const humanThreshold =
    options.humanThreshold ?? CLASSIFIER_DEFAULTS.humanThreshold
  if (
    !(
      Number.isFinite(agentThreshold) &&
      Number.isFinite(humanThreshold) &&
      agentThreshold >= 0 &&
      agentThreshold <= 20 &&
      humanThreshold >= -10 &&
      humanThreshold < agentThreshold
    )
  )
    throw Error(
      'Choose a humanThreshold strictly below agentThreshold. Use -10 to 20 for human and 0 to 20 for agent.',
    )
  return { agentThreshold, humanThreshold }
}

function readCount(s: string | undefined, name: string, record: number) {
  if (!s) return null
  const value = Number(s.replaceAll(',', ''))
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(s) || !Number.isSafeInteger(value))
    throw Error(
      'Check ' +
        name +
        ' on data row ' +
        record +
        '. Supply a nonnegative whole number, or leave it blank if unknown.',
    )
  return value
}
function add(a: number | null, b: number | null) {
  if (a === null || b === null) return null
  if (!Number.isSafeInteger(a + b))
    throw Error(
      'A total exceeded the safe integer range. Check counts and split the export.',
    )
  return a + b
}
const pattern = (a: Audience) =>
  a === 'agent' ? 'agent-like' : a === 'human' ? 'human-like' : 'uncertain'
export function diagnosticRow(
  input: Input,
  withClicks: boolean,
  options: Options,
) {
  const { record, query, pairs, impressions, clicks, volume } = input
  const wording = classifyQuery(query)
  const metrics =
    withClicks && clicks !== null && impressions !== null
      ? { clicks, impressions }
      : {}
  const result = classifyQuery(query, metrics, options)
  return {
    record,
    ...(options.includeQueries ? { query } : {}),
    pattern: pattern(result.audience),
    score: result.score,
    impressions,
    clicks,
    signals: result.signals.map((s) => s.id),
    wordingOnly: pattern(wording.audience),
    wordingScore: wording.score,
    basis: withClicks ? 'wording-and-clicks' : 'wording-only',
    volume,
    pairs,
  }
}

/** Parse a single uploaded query list, or a set of exact query and page pairs.
 * Never fetch a URL, infer a missing metric, or include the source text by default.
 * Keep case, particularly OR and AND, because the scoring rules depend on it. */
export function analyzeQueryFile(sourceCsv: string, options: Options = {}) {
  if (
    options.includeQueries !== undefined &&
    typeof options.includeQueries !== 'boolean'
  )
    throw Error('Use a boolean to request query text.')
  const thresholds = queryThresholds(options)
  const records = parseObservationRows(sourceCsv, [])
  const fields = Object.keys(records[0] ?? {})
  const normal = (s: string) => s.replace(/[\s_-]/g, '')
  function column(...aliases: string[]) {
    const matches = fields.filter((s) => aliases.includes(normal(s)))
    if (matches.length > 1)
      throw Error(
        'Use one ' + aliases[0] + ' column and a single reporting period.',
      )
    return matches[0]
  }
  const queryField = column(
    'query',
    'topqueries',
    'keyword',
    'keywords',
    'queries',
    'searchterm',
  )
  const pageField = column(
    'page',
    'toppages',
    'landingpage',
    'url',
    'landingpageurl',
  )
  const clickField = column('clicks'),
    imprField = column('impressions', 'impr'),
    volField = column('volume', 'searchvolume', 'avgmonthlysearches')
  if (!queryField)
    throw Error(
      'Add a Query or Top queries heading. Use one property and one period.',
    )
  if (pageField && volField)
    throw Error(
      'Keep estimated volume in a separate query-only list. Repeating it on each page would overcount it.',
    )
  for (const s of fields) {
    if ([queryField, pageField, clickField, imprField, volField].includes(s))
      continue
    if (
      ![
        'position',
        'avgposition',
        'averageposition',
        'ctr',
        'clickthroughrate',
        'intent',
        'keyworddifficulty',
        'kd',
        'cpc',
        'competition',
        'trend',
      ].includes(normal(s))
    )
      throw Error(
        'Use one period and one market. Keep Query, optional Page, Clicks and Impressions. Separate comparison columns and other breakdowns first.',
      )
  }
  const seen = new Map<string, Counts>(),
    groups = new Map<string, Input>()
  let duplicates = 0,
    missingClicks = 0,
    missingImpressions = 0
  let totalClicks: number | null = 0,
    totalImpressions: number | null = 0
  for (const [i, source] of records.entries()) {
    const record = i + 1
    const query = source[queryField]
    if (!query || query.length > 4096 || /[\p{Cc}\u2028\u2029]/u.test(query))
      throw Error(
        'Check query text on data row ' +
          record +
          '. Supply 1 to 4,096 characters without controls.',
      )
    if (/(?:…|\.\.\.)$/.test(query))
      throw Error(
        'Data row ' +
          record +
          ' appears shortened. Use the original full query from the export.',
      )
    let page = ''
    if (pageField) {
      const raw = source[pageField] ?? ''
      if (!/^https?:\/\/[^/\s]/i.test(raw) || /\s/.test(raw))
        throw Error(
          'Use a complete HTTP or HTTPS page URL on data row ' + record + '.',
        )
      try {
        page = observationPage(raw).url
      } catch {
        throw Error(
          'Check the page URL on data row ' +
            record +
            '. Remove any credentials.',
        )
      }
    }
    const clicks = readCount(
      clickField ? source[clickField] : undefined,
      'clicks',
      record,
    )
    const impressions = readCount(
      imprField ? source[imprField] : undefined,
      'impressions',
      record,
    )
    const volume = readCount(
      volField ? source[volField] : undefined,
      'volume',
      record,
    )
    if (impressions === 0 && clicks !== null && clicks > 0)
      throw Error(
        'Data row ' +
          record +
          ' has clicks but zero impressions. Check that both columns cover the same period.',
      )
    const key = JSON.stringify([query, page])
    const prev = seen.get(key)
    if (prev) {
      if (
        prev.clicks !== clicks ||
        prev.impressions !== impressions ||
        prev.volume !== volume
      )
        throw Error(
          'Conflicting duplicate at data row ' +
            record +
            '. Keep one row per exact query or query and page pair.',
        )
      duplicates++
      continue
    }
    seen.set(key, { clicks, impressions, volume })
    if (clicks === null) missingClicks++
    if (impressions === null) missingImpressions++
    totalClicks = add(totalClicks, clicks)
    totalImpressions = add(totalImpressions, impressions)
    const existing = groups.get(query)
    if (existing) {
      existing.pairs++
      existing.clicks = add(existing.clicks, clicks)
      existing.impressions = add(existing.impressions, impressions)
    } else
      groups.set(query, {
        record,
        query,
        pairs: 1,
        clicks,
        impressions,
        volume,
      })
  }
  const measured = !missingClicks && !missingImpressions
  const gaps: string[] = []
  if (!measured && (clickField || imprField))
    gaps.push(
      'Missing clicks or impressions. Every query uses wording alone. Restore both counts on all rows before comparing click signals.',
    )
  const rows = Array.from(groups.values(), (input) =>
    diagnosticRow(input, measured, {
      ...thresholds,
      includeQueries: options.includeQueries,
    }),
  )
  const counts = { human: 0, agent: 0, uncertain: 0 }
  let agent = 0,
    words = 0,
    changed = 0
  for (const row of rows) {
    const predicted = row.pattern === 'agent-like'
    const wording = row.wordingOnly === 'agent-like'
    counts[
      predicted ? 'agent' : row.pattern === 'human-like' ? 'human' : 'uncertain'
    ]++
    if (predicted) agent += row.impressions ?? 0
    if (wording) words += row.impressions ?? 0
    if (measured) {
      const baseline =
        thresholds.agentThreshold === CLASSIFIER_DEFAULTS.agentThreshold
          ? predicted
          : classifyQuery(records[row.record - 1]?.[queryField] ?? '', {
              clicks: row.clicks ?? undefined,
              impressions: row.impressions ?? undefined,
            }).audience === 'agent'
      if (wording !== baseline) changed++
    }
  }
  const share = (value: number) =>
    totalImpressions
      ? Math.round((value / totalImpressions) * 1000) / 1000
      : null
  const basis = measured ? 'wording-and-clicks' : 'wording-only'
  return {
    rows,
    gaps,
    basis,
    thresholds,
    observedRows: seen.size,
    agentImpressionShare: share(agent),
    wordingOnly: {
      agentImpressionShare: share(words),
      changedByClickSignals: measured ? changed : null,
      defaultThreshold: CLASSIFIER_DEFAULTS.agentThreshold,
    },
    summary: {
      inputRows: records.length,
      duplicates,
      uniqueQueries: groups.size,
      granularity: pageField ? 'query-page' : 'query',
      missingClicks,
      missingImpressions,
      totalClicks,
      totalImpressions,
      counts,
    },
  }
}
