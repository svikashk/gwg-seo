import { createHash } from 'node:crypto'
import { parse } from 'csv-parse/sync'
import { z } from 'zod'
import { GwgError } from '../model.js'
import {
  type Answer,
  citationEvidence,
  countableAnswer,
} from './ai-evidence.js'
import { type Research, unresolvedOverlap } from './ai-research.js'
import { round } from './shared.js'

const labelField = z.strictObject({
  id: z.string().regex(/^answer-[a-f0-9]{24}$/),
  mentioned: z.boolean().nullable(),
  cited: z.boolean().nullable(),
})
type Label = z.infer<typeof labelField>
export const reviewField = z
  .strictObject({
    seed: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe('Choose once before reviewing. Keep fixed for scoring.'),
    size: z
      .number()
      .int()
      .min(1)
      .max(50)
      .describe(
        'Requested number of distinct answer slots, sampled without replacement.',
      ),
    labels: z
      .array(labelField)
      .min(1)
      .max(50)
      .optional()
      .describe(
        'Independent labels for the selected IDs. Use null to abstain.',
      ),
    labelsCsv: z
      .string()
      .min(1)
      .max(500000)
      .optional()
      .describe(
        'Completed local review CSV instead of labels. Enter true, false or blank for mentioned and cited.',
      ),
  })
  .optional()
  .describe(
    'Draw a repeatable review worksheet from one local snapshot, then optionally compare human labels. Never makes provider requests.',
  )

function invalid(message: string): never {
  throw new GwgError('INVALID_INPUT', message)
}
function decision(raw: string) {
  const v = raw.trim().toLowerCase()
  if (!v) return null
  if (v === 'true' || v === 'false') return v === 'true'
  return invalid(
    'Use true, false or a blank in the mentioned and cited columns.',
  )
}
function readLabels(csv: string): Label[] {
  let parsed: string[][]
  try {
    parsed = parse(csv, {
      bom: true,
      skip_empty_lines: true,
      max_record_size: 20000,
      to: 52,
    })
  } catch {
    return invalid(
      'Check CSV quoting and column counts. Use the original UTF-8 worksheet.',
    )
  }
  const [head = [], ...body] = parsed
  const fields = head.map((h) => h.trim().toLowerCase())
  if (
    !body.length ||
    body.length > 50 ||
    fields.length !== new Set(fields).size ||
    !['id', 'mentioned', 'cited'].every((h) => fields.includes(h))
  )
    return invalid(
      'Supply 1 to 50 review rows and one column each for id, mentioned and cited.',
    )
  return body.map((row) => {
    const at = (key: string) => row[fields.indexOf(key)] ?? ''
    return {
      id: at('id').trim(),
      mentioned: decision(at('mentioned')),
      cited: decision(at('cited')),
    }
  })
}

const digest = (parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const method = 'sha256-slot-v1'
function audit(
  selected: { id: string; answer: Answer }[],
  labels: Map<string, Label>,
  field: 'mentioned' | 'cited',
  measurable: (a: Answer) => boolean,
) {
  let unmeasured = 0,
    missing = 0,
    abstained = 0,
    truePositive = 0,
    trueNegative = 0,
    falsePositive = 0,
    falseNegative = 0
  const disagreementsById: string[] = []
  for (const { id, answer } of selected) {
    const expected = labels.get(id)?.[field]
    if (!measurable(answer)) {
      unmeasured++
      continue
    }
    if (expected === undefined) {
      missing++
      continue
    }
    if (expected === null) {
      abstained++
      continue
    }
    const found = answer.brand[field]
    if (expected !== found) disagreementsById.push(id)
    if (found) {
      if (expected) truePositive++
      else falsePositive++
    } else if (expected) falseNegative++
    else trueNegative++
  }
  const agreements = truePositive + trueNegative
  const disagreements = falsePositive + falseNegative
  const compared = agreements + disagreements
  const fraction = (n: number, total: number) =>
    total ? round(n / total, 4) : null
  return {
    unmeasured,
    missing,
    abstained,
    compared,
    agreements,
    disagreements,
    truePositive,
    trueNegative,
    falsePositive,
    falseNegative,
    accuracy: fraction(agreements, compared),
    precision: fraction(truePositive, truePositive + falsePositive),
    recall: fraction(truePositive, truePositive + falseNegative),
    disagreementsById,
  }
}

/** Selection depends on the schedule and seed, never on the brand outcome.
 * A label also binds the snapshot, draw and answer so stale sheets fail closed. */
export function answerReview(
  r: Research,
  snapshot: string,
  input: NonNullable<z.infer<typeof reviewField>>,
) {
  const { seed, size } = input
  if (input.labels && input.labelsCsv)
    invalid('Supply labels or labelsCsv, never both.')
  const eligible = r.answers.filter(countableAnswer)
  const selected = eligible
    .map((answer) => {
      const key = digest([
        method,
        seed,
        r.promptSetKey,
        answer.prompt,
        answer.provider,
        answer.sample ?? 1,
      ])
      const id =
        'answer-' +
        digest([
          snapshot,
          key,
          size,
          answer.answerDigest,
          answer.excerpt,
          answer.model,
          answer.evidence?.citedSources,
        ]).slice(0, 24)
      return { key, id, answer }
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, size)
  const labels = new Map<string, Label>()
  for (const label of input.labelsCsv
    ? readLabels(input.labelsCsv)
    : (input.labels ?? [])) {
    if (labels.has(label.id) || !selected.some((s) => s.id === label.id))
      invalid(
        'A review ID is repeated or outside this draw. Keep the original snapshot, seed, size and row IDs.',
      )
    labels.set(label.id, label)
  }
  const rows = selected.map(({ answer: a, id }) => ({
    id,
    provider: a.provider,
    model: a.model,
    prompt: a.prompt,
    sample: a.sample ?? 1,
    excerpt: a.excerpt,
    excerptComplete:
      a.answerLength === undefined ? null : a.answerLength === a.excerpt.length,
  }))
  const measurable = (a: Answer) =>
    !!r.brand.domain &&
    citationEvidence(a) &&
    typeof a.brand.cited === 'boolean'
  const groups = r.providers.map((provider) => ({
    provider,
    planned: r.prompts.length * (r.samples ?? 1),
    eligible: eligible.filter((a) => a.provider === provider).length,
    selected: rows.filter((a) => a.provider === provider).length,
  }))
  return {
    method,
    seed,
    requested: size,
    eligible: eligible.length,
    selected: rows.length,
    groups,
    labelsReceived: labels.size,
    mentions: audit(
      selected,
      labels,
      'mentioned',
      (a) => !unresolvedOverlap(r) && typeof a.brand.mentioned === 'boolean',
    ),
    citations: audit(selected, labels, 'cited', measurable),
    rows,
  }
}
