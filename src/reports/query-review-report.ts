import { z } from 'zod'
import { GwgError, report } from '../model.js'
import { prepareQueryReview, scoreQueryReview } from './query-review.js'

const input = z.string().min(1).max(2_000_000)
export const queryReview = z.strictObject({
  sourceCsv: input.describe(
    'Local CSV or TSV with query or Top queries. One record per line, up to 10,000. Remove sensitive text first.',
  ),
  prepare: z
    .boolean()
    .optional()
    .describe(
      'Set true only to return a blind CSV containing query text for private review. Omit both reviewer files in that mode.',
    ),
  firstCsv: input
    .optional()
    .describe(
      'First independent review, text,label. Use agent, human, uncertain or blank.',
    ),
  secondCsv: input
    .optional()
    .describe('Second independent review of the same sheet, text,label.'),
})
const id = 'search.agent-queries'
export function queryReviewReport(
  input: z.infer<typeof queryReview>,
  limit: number,
) {
  const { sourceCsv, firstCsv, secondCsv, prepare } = input
  try {
    if (prepare) {
      if (firstCsv || secondCsv)
        throw Error('Omit reviewer files when preparing the blind sheet.')
      const packet = prepareQueryReview(sourceCsv)
      if (Buffer.byteLength(JSON.stringify(packet, null, 2)) > 1_950_000)
        throw Error(
          'Reduce the sample to fit the private review sheet within 2 MB.',
        )
      return report(
        id,
        { mode: 'prepare', costUsd: 0, ...packet },
        [],
        [],
        [
          'This sheet contains private query text. Give separate copies to two authorized reviewers and ask each to label wording independently.',
        ],
      )
    }
    if (!firstCsv || !secondCsv)
      throw Error(
        'Supply both reviewer files or set prepare to true for a private blank sheet.',
      )
    const { rows, ...review } = scoreQueryReview(sourceCsv, firstCsv, secondCsv)
    const gaps: string[] = []
    if (review.consensus !== review.unique)
      gaps.push(
        `Only ${review.consensus} of ${review.unique} unique queries had matching decisive labels. Review missing labels, abstentions and disagreements before generalizing.`,
      )
    if (
      (!review.agent.tp && !review.agent.fn) ||
      (!review.human.tp && !review.human.fn)
    )
      gaps.push(
        'At least one wording class has no consensus examples. Include both classes before comparing performance.',
      )
    const result = report(
      id,
      {
        mode: 'wording-review',
        costUsd: 0,
        review,
        summary: {
          unique: review.unique,
          consensus: review.consensus,
          coverage: review.coverage,
          agreement: review.agreement,
          agentF1: review.agent.f1,
          humanF1: review.human.f1,
        },
        truncated: rows.length > limit,
        rows: rows.slice(0, limit),
      },
      gaps,
      [],
      [
        'Only wording was scored. The files cannot establish reviewer independence, query provenance or who searched. Never use these scores as a traffic split.',
        'Agreement is among decisive pairs. Coverage is consensus divided by unique queries. Each reference class includes uncertain predictions as misses. Undefined ratios are null.',
        'Records point to the first matching data row in the source. The display limit affects rows only.',
      ],
    )
    if (!review.consensus) result.coverage.status = 'unavailable'
    return result
  } catch (e) {
    throw new GwgError(
      'INVALID_INPUT',
      e instanceof Error ? e.message : 'Check the three local CSV files.',
    )
  }
}
