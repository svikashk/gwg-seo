import { createHash } from 'node:crypto'
import { z } from 'zod'
import { GwgError } from '../model.js'
import {
  type Answer,
  analyzeAnswer,
  type Mention,
  samplingStats,
} from './ai-evidence.js'
import {
  CAPTURE_SURFACES,
  ensureDistinctHosts,
  entity,
  MAX_PROMPTS,
  OVERLAP_NOTE,
  type Research,
  type ResearchInput,
  validDomain,
} from './ai-research.js'
import {
  hasOverlap,
  labelPrompts,
  MENTION_RULE,
  nameKey,
} from './entity-mentions.js'
import { analyzeQueryTrace } from './query-trace.js'

export const captureField = z
  .strictObject({
    kind: z
      .enum(['manual', 'fixture'])
      .describe(
        'Declare an actual manual observation or a fictional exercise. Never mix these.',
      ),
    surface: z.enum(CAPTURE_SURFACES),
    observedAt: z.iso
      .datetime({ offset: true })
      .describe('Time this batch was observed, including time zone.'),
    context: z
      .string()
      .trim()
      .min(1)
      .max(150)
      .describe(
        'Stable comparison label for market, language, model if known and account conditions. Omit personal details.',
      ),
    answers: z
      .array(
        z.strictObject({
          prompt: z.string().trim().min(3).max(1000),
          sample: z.number().int().min(1).max(10),
          text: z.string().trim().min(1).max(20000),
          complete: z
            .boolean()
            .describe(
              'False for a truncated answer. Leave out missing samples.',
            ),
        }),
      )
      .min(1)
      .max(100),
  })
  .optional()
  .describe(
    'Analyze supplied answer text locally with no provider calls. Use samples for planned repetitions. Text cannot establish retrieval, citations or visits.',
  )

export function analyzeCapture(
  input: ResearchInput & {
    capture: NonNullable<z.infer<typeof captureField>>
    estimateOnly?: boolean
  },
  now: Date,
) {
  const { capture } = input
  if (
    input.allowPaid ||
    input.estimateOnly ||
    input.providers ||
    input.models ||
    input.category ||
    input.googleAi ||
    input.judge ||
    input.mode ||
    input.page ||
    input.verifyCitations ||
    input.maxSearches !== undefined
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use capture by itself with brand, domain, competitors, prompts and samples. Remove provider, price and verification options.',
    )
  if (!input.brand)
    throw new GwgError(
      'INVALID_INPUT',
      'Supply the brand name to look for in the captured answers.',
    )
  if (Date.parse(capture.observedAt) > now.getTime())
    throw new GwgError(
      'INVALID_INPUT',
      'The observation time cannot be in the future.',
    )
  const brand = {
    name: input.brand,
    domain: input.domain ? validDomain(input.domain) : '',
  }
  const competitors = (input.competitors ?? []).map(entity)
  if (
    new Set([brand, ...competitors].map((e) => nameKey(e.name))).size !==
    competitors.length + 1
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Supply distinct brand and competitor names.',
    )
  ensureDistinctHosts([brand, ...competitors])
  const texts = input.prompts?.length
    ? input.prompts
    : [...new Set(capture.answers.map((row) => row.prompt))]
  if (texts.length > MAX_PROMPTS || texts.length !== new Set(texts).size)
    throw new GwgError(
      'INVALID_INPUT',
      'Use up to 25 distinct prompts. Repeat a prompt by increasing samples.',
    )
  const samples = input.samples ?? 1
  if (
    texts.length * samples > 100 ||
    Buffer.byteLength(JSON.stringify(capture)) > 500000
  )
    throw new GwgError(
      'INPUT_LIMIT',
      'Use at most 100 planned answers and 500,000 bytes per capture.',
    )
  const { kind, context, surface, observedAt } = capture
  const provider = `${kind}:${surface}` as const
  const slots = new Set<string>()
  const answers: Answer[] = []
  const failures: Research['failures'] = []
  const slot = (prompt: string, sample: number) =>
    JSON.stringify([prompt, sample])
  const textOnly = (m: Mention): Mention => ({
    mentioned: m.mentioned,
    matchedBy: m.matchedBy,
    position: m.position,
    cited: null,
    verified: null,
    citationPosition: null,
  })
  for (const row of capture.answers) {
    const key = slot(row.prompt, row.sample)
    if (!texts.includes(row.prompt) || row.sample > samples || slots.has(key))
      throw new GwgError(
        'INVALID_INPUT',
        'Use one row per planned prompt and sample number, starting at 1. Set samples to the planned repetitions.',
      )
    slots.add(key)
    const result = analyzeAnswer(
      row.prompt,
      {
        provider,
        mode: 'manual',
        model: 'unverified',
        text: row.text,
        generatedUrls: [],
        retrievedSources: [],
        citedSources: [],
        searchQueries: null,
        searchCalls: null,
        incomplete: !row.complete,
      },
      brand,
      competitors,
      row.sample,
    )
    // A pasted link could be a citation, a generated URL or UI text. None is known.
    delete result.evidence
    delete result.searchObserved
    result.brand = textOnly(result.brand)
    result.competitors = Object.fromEntries(
      Object.entries(result.competitors).map(([name, m]) => [
        name,
        textOnly(m),
      ]),
    )
    answers.push(result)
  }
  for (const prompt of texts)
    for (let sample = 1; sample <= samples; sample++) {
      if (!slots.has(slot(prompt, sample)))
        failures.push({ prompt, provider, sample, code: 'MISSING_OBSERVATION' })
    }
  const promptSetKey = createHash('sha256')
    .update(
      JSON.stringify([
        'capture-v1',
        kind,
        surface,
        context,
        brand,
        competitors.map((c) => [c.name, c.domain]).sort(),
        [...texts].sort(),
        samples,
      ]),
    )
    .digest('hex')
    .slice(0, 16)
  const research: Research = {
    mentionRule: MENTION_RULE,
    brand,
    competitors,
    providers: [provider],
    prompts: labelPrompts(
      texts.map((text) => ({ text, generated: false })),
      brand,
      competitors,
    ),
    samples,
    mode: 'manual',
    promptSetKey,
    answers,
    failures,
    capture: { kind, surface, context, observedAt },
    samplingStats: samplingStats(answers, competitors, brand),
  }
  const reasons = [
    kind === 'fixture'
      ? 'Fictional exercise. Do not present these results as observed visibility.'
      : 'Manual capture. Surface, collection conditions and observation time were supplied by the user and could not be independently authenticated.',
    'Only text mentions and their order can be assessed. Search activity, retrieval, generated links, attached citations, verified destinations and visits are unknown. No provider calls were made.',
    'Missing and incomplete answers stay out of mention rates. Check the planned sample size and inspect the original wording before acting.',
  ]
  if (hasOverlap([brand, ...competitors])) reasons.push(OVERLAP_NOTE)
  if (!input.prompts?.length)
    reasons.push(
      'The prompt list was derived from the supplied answers. Entirely absent prompts cannot be counted unless you provide the planned list.',
    )
  if (failures.length)
    reasons.push(
      `${failures.length} planned observations were missing. See failures.`,
    )
  research.fanOut = analyzeQueryTrace(research)
  return { research, reasons }
}
