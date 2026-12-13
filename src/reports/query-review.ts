// Blind the reviewer to the source rank, click metrics and model output.
// The supplied labels describe language only. A CSV cannot prove provenance.
import { type Audience, classifyQuery } from './deep-search-classify.js'
import { parseObservationRows } from './export-analysis.js'

function source(sourceCsv: string) {
  const rows = parseObservationRows(sourceCsv, [])
  const index = new Map<string, number>()
  for (const [i, row] of rows.entries()) {
    if (Object.hasOwn(row, 'query') === Object.hasOwn(row, 'top queries'))
      throw Error('Use one query column named query or Top queries.')
    const query = row.query ?? row['top queries']
    if (!query || query.length > 4096 || /[\p{Cc}\u2028\u2029]/u.test(query))
      throw Error(
        `Check source record ${i + 1}. Use one nonempty query up to 4,096 characters without control characters.`,
      )
    if (!index.has(query)) index.set(query, i + 1)
  }
  return { index, records: rows.length }
}

// Reproducible order independent of source position, metrics and labels.
// This is an ordering key only. Match returned labels on the full text.
function order(text: string) {
  let n = 2166136261
  for (let i = 0; i < text.length; i++)
    n = Math.imul(n ^ text.charCodeAt(i), 16777619)
  return n >>> 0
}

export function prepareQueryReview(sourceCsv: string) {
  const { index, records } = source(sourceCsv)
  const queries = Array.from(index.keys(), (query) => ({
    query,
    key: order(query),
  }))
  queries.sort((a, b) => a.key - b.key || (a.query < b.query ? -1 : 1))
  // A literal prefix prevents queries that start with a formula from running
  // in a spreadsheet. Do not strip punctuation from operator queries.
  const csv = [
    'text,label',
    ...queries.map(({ query }) => `"Text: ${query.replaceAll('"', '""')}",`),
  ].join('\r\n')
  if (csv.length + index.size * 9 > 2_000_000)
    throw Error(
      'Use a smaller sample so the labelled CSV fits within two million characters.',
    )
  return { csv, unique: index.size, records }
}

function review(csv: string, index: Map<string, number>, name: string) {
  const labels = new Map<string, Audience | null>()
  const rows = parseObservationRows(csv, ['text', 'label'])
  for (const [i, row] of rows.entries()) {
    const text = row.text ?? ''
    const query = text.slice(6)
    if (
      Object.keys(row).length !== 2 ||
      !text.startsWith('Text: ') ||
      !index.has(query)
    )
      throw Error(
        `Check ${name} review record ${i + 1}. Keep only text,label and preserve the original Text: prefix and query.`,
      )
    if (labels.has(query))
      throw Error(
        `Duplicate query in ${name} review record ${i + 1}. Use one label per query.`,
      )
    const label = row.label?.toLowerCase() || null
    if (
      label !== null &&
      label !== 'agent' &&
      label !== 'human' &&
      label !== 'uncertain'
    )
      throw Error(
        `Check ${name} review record ${i + 1}. Use agent, human, uncertain or leave label blank.`,
      )
    labels.set(query, label)
  }
  return labels
}

const ratio = (n: number, d: number) => (d ? n / d : null)
type Counts = Record<Audience, number>
function metrics(positive: Counts, negative: Counts, label: 'agent' | 'human') {
  const tp = positive[label],
    fp = negative[label]
  const fn =
    positive.uncertain + positive[label === 'agent' ? 'human' : 'agent']
  return {
    tp,
    fp,
    fn,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    f1: ratio(2 * tp, 2 * tp + fp + fn),
  }
}

export function scoreQueryReview(
  sourceCsv: string,
  firstCsv: string,
  secondCsv: string,
) {
  const { index, records } = source(sourceCsv)
  const a = review(firstCsv, index, 'first'),
    b = review(secondCsv, index, 'second')
  const matrix = {
    agent: { agent: 0, human: 0, uncertain: 0 },
    human: { agent: 0, human: 0, uncertain: 0 },
  }
  const counts = { missing: 0, abstained: 0, disagreed: 0, consensus: 0 }
  const rows = Array.from(index, ([query, record]) => {
    const first = a.get(query) ?? null,
      second = b.get(query) ?? null
    const prediction = classifyQuery(query).audience
    const status =
      !first || !second
        ? 'missing'
        : first === 'uncertain' || second === 'uncertain'
          ? 'abstained'
          : first !== second
            ? 'disagreed'
            : 'consensus'
    counts[status]++
    if (status === 'consensus' && first && first !== 'uncertain')
      matrix[first][prediction]++
    return { record, first, second, status, prediction }
  })
  return {
    records,
    unique: index.size,
    paired: index.size - counts.missing,
    ...counts,
    agreement: ratio(counts.consensus, counts.consensus + counts.disagreed),
    coverage: ratio(counts.consensus, index.size),
    matrix,
    agent: metrics(matrix.agent, matrix.human, 'agent'),
    human: metrics(matrix.human, matrix.agent, 'human'),
    rows,
  }
}
