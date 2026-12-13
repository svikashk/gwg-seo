import { z } from 'zod'
import { GwgError, webUrl } from '../model.js'
import type { RunContext } from './shared.js'

const count = z.number().int().nonnegative()
const score = count.max(100)
const date = z.iso.date()
const optionalDate = z.union([date, z.literal('')])

/** The live comparison and offline review use the same HTML checks. Each
 * check reads only its own fields. An incomplete sample can still support
 * an unrelated check, but an unknown value must never count as a failure. */
function check<T>(schema: z.ZodType<T>, pass: (value: T) => boolean) {
  return (metrics: unknown) => {
    const value = schema.safeParse(metrics)
    return value.success ? pass(value.data) : null
  }
}
export const answerRules: [
  string,
  string,
  (metrics: unknown) => boolean | null,
][] = [
  [
    'answerFirst',
    'direct answer right after the H1',
    check(z.object({ answerFirst: z.boolean() }), (m) => m.answerFirst),
  ],
  [
    'questionHeadings',
    'question-shaped subheadings',
    check(z.object({ questionHeadings: count }), (m) => m.questionHeadings > 0),
  ],
  [
    'schemaTypes',
    'JSON-LD structured data',
    check(
      z.object({ schemaTypes: z.array(z.string().trim().min(1)) }),
      (m) => m.schemaTypes.length > 0,
    ),
  ],
  [
    'freshness',
    'a date within the last 365 days',
    check(
      z
        .object({ ageDays: count.nullable(), freshness: optionalDate })
        .refine((m) => (m.ageDays === null) === (m.freshness === '')),
      (m) => m.ageDays !== null && m.ageDays <= 365,
    ),
  ],
  [
    'author',
    'an author or byline signal',
    check(z.object({ author: z.string().trim() }), (m) => !!m.author),
  ],
  [
    'citations',
    'links to outside sources',
    check(z.object({ citations: count }), (m) => m.citations > 0),
  ],
  [
    'listsOrTables',
    'lists or tables',
    check(
      z.object({ lists: count, tables: count }),
      (m) => m.lists + m.tables > 0,
    ),
  ],
]

const savedComparison = z.object({
  schemaVersion: z.literal(1),
  id: z.literal('ai.answer-compare'),
  generatedAt: z.iso.datetime(),
  coverage: z.object({
    status: z.enum(['complete', 'partial', 'unavailable']),
  }),
  data: z.object({
    question: z.string().max(300),
    pages: z
      .array(
        z.object({
          url: z.string().max(4096),
          role: z.enum(['you', 'competitor']),
          metrics: z.record(z.string(), z.unknown()),
        }),
      )
      .max(4),
    failures: z.array(z.object({ url: z.string().max(4096) })).max(4),
  }),
})

/** Recompute only the requested pair. A score gap against the best of three
 * or a shortfall against a median cannot be attributed to a specific rival. */
export async function reviewPages(
  snapshot: string,
  question: string,
  ownUrl: string,
  rivalUrl: string,
  ctx: RunContext,
) {
  if (!ctx.store)
    throw new GwgError(
      'STORE_UNAVAILABLE',
      'Page comparisons need local storage.',
    )
  const parsed = savedComparison.safeParse(await ctx.store.read(snapshot))
  if (!parsed.success)
    throw new GwgError(
      'SNAPSHOT_MISSING',
      'Provide a saved ai.answer-compare report with its original page rows.',
    )
  const { generatedAt, coverage, data } = parsed.data
  const gaps: string[] = []
  const limitations: string[] = []
  const evidence: {
    metric: string
    you: boolean | number
    competitor: boolean | number
  }[] = []
  const unavailable = (reason: string) => ({
    generatedAt,
    matched: false,
    gaps,
    evidence,
    limitations: [reason],
  })
  if (coverage.status === 'unavailable')
    return unavailable('The page comparison was unavailable.')
  if (!question.trim() || data.question !== question)
    return unavailable('The saved comparison needs the exact same question.')
  const own = webUrl(ownUrl)
  const rival = webUrl(rivalUrl)
  const yours = data.pages.filter((p) => p.role === 'you')
  const theirs = data.pages.filter(
    (p) => p.role === 'competitor' && p.url === rival,
  )
  const you = yours[0],
    other = theirs[0]
  if (
    own === rival ||
    !you ||
    you.url !== own ||
    !other ||
    yours.length !== 1 ||
    theirs.length !== 1 ||
    data.pages.some((p) => p.role === 'competitor' && p.url === own) ||
    data.failures.some((f) => f.url === own || f.url === rival)
  )
    return unavailable(
      'The comparison needs a successful, distinct page for each exact URL in its original role.',
    )
  if ([you, other].some((row) => row.metrics.wordCount === 0))
    return unavailable(
      'A page had no captured text. Repeat the comparison before drawing conclusions.',
    )
  if (coverage.status === 'partial')
    limitations.push(
      'The saved comparison has partial coverage. Only this pair of pages was checked.',
    )
  let checked = 0
  for (const [metric, , pass] of answerRules) {
    const a = pass(you.metrics),
      b = pass(other.metrics)
    if (a === null || b === null) continue
    if (
      metric === 'freshness' &&
      [you, other].some(({ metrics }) => {
        if (!metrics.freshness) return false
        // Only a calendar day survives in the report. Allow one day of rounding.
        const days =
          (Date.parse(generatedAt.slice(0, 10)) -
            Date.parse(String(metrics.freshness))) /
          86_400_000
        return days < 0 || Math.abs(days - Number(metrics.ageDays)) > 1
      })
    )
      continue
    checked++
    if (!a && b) evidence.push({ metric, you: a, competitor: b })
  }
  for (const [metric, schema, hasGap] of [
    ['citationReadiness', score, (a: number, b: number) => b - a >= 15],
    ['wordCount', count, (a: number, b: number) => a < b / 2],
  ] as const) {
    const a = schema.safeParse(you.metrics[metric]),
      b = schema.safeParse(other.metrics[metric])
    if (!a.success || !b.success) continue
    checked++
    if (hasGap(a.data, b.data))
      evidence.push({ metric, you: a.data, competitor: b.data })
  }
  if (!checked) return unavailable('No comparable page metrics were available.')
  if (checked < answerRules.length + 2)
    limitations.push('Incomplete or invalid page metrics were skipped.')
  for (const row of evidence) gaps.push(row.metric)
  return { generatedAt, matched: true, gaps, evidence, limitations }
}
