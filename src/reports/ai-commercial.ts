import { z } from 'zod'
import { GwgError, webUrl } from '../model.js'
import { isRedirectCitation } from '../providers/llm.js'
import {
  type Answer,
  citationEvidence,
  countableAnswer,
  onDomain,
  sourceDomain,
} from './ai-evidence.js'
import {
  obtain,
  planResearch,
  type Research,
  type ResearchInput,
} from './ai-research.js'
import { type RunContext, round } from './shared.js'

export const promptValues = z
  .array(
    z.strictObject({
      prompt: z.string().trim().min(3).max(1000),
      value: z
        .number()
        .nonnegative()
        .max(1_000_000_000)
        .describe(
          'Relative business priority in points. Zero is valid. Never interpreted as observed revenue.',
        ),
    }),
  )
  .min(1)
  .max(25)
  .optional()
  .describe(
    'Optional local weights for exact prompt texts. Omitted prompts stay unweighted. Never sent to model providers.',
  )

function weightsFor(
  prompts: Research['prompts'],
  values: z.infer<typeof promptValues>,
) {
  const weights = new Map<string, number>()
  for (const { prompt, value } of values ?? []) {
    if (weights.has(prompt) || !prompts.some((p) => p.text === prompt))
      throw new GwgError(
        'INVALID_INPUT',
        'Each promptValues entry must match a distinct prompt in the selected run.',
      )
    weights.set(prompt, value)
  }
  return weights
}

export async function commercialRun(
  {
    promptValues: values,
    ...input
  }: ResearchInput & { promptValues?: z.infer<typeof promptValues> },
  ctx: RunContext,
) {
  // Validate names before any billable requests. Never pass priorities to a provider.
  if (values && !input.snapshot)
    weightsFor(planResearch(input, ctx, true).prompts, values)
  const run = await obtain(input, ctx, true)
  const raw = run.research
  const weights = weightsFor(raw.prompts, values)
  const answers = raw.answers.filter(countableAnswer)
  const research = { ...raw, answers }
  const evidenceCoverage = coverageOf(raw)
  const commercial = priorities(research, weights)
  const reasons = [...run.reasons, ...evidenceNotes]
  if (evidenceCoverage.expected !== answers.length)
    reasons.push(
      'Some scheduled answers are missing or excluded. Inspect evidenceCoverage. Unfinished prompt/provider groups have no priority score.',
    )
  if (weights.size && weights.size < raw.prompts.length)
    reasons.push(
      'Some prompts lack business weights. Their priorities remain null.',
    )
  return { ...run, raw, research, reasons, commercial, evidenceCoverage }
}

export const evidenceNotes = [
  'Incomplete answers and search-enabled answers without observed search stay out of rates. Complete model-only and legacy answers can support text mentions only. Provider citation rates need non-empty source annotations with attributable domains. Empty or missing source metadata means unknown.',
]
export function coverageOf(r: Research) {
  const included = r.answers.filter(countableAnswer)
  return {
    expected: r.providers.length * r.prompts.length * (r.samples ?? 1),
    received: r.answers.length,
    included: included.length,
    incomplete: r.answers.filter((a) => a.incomplete).length,
    searchUnobserved: r.answers.filter(
      (a) => !a.incomplete && a.mode === 'search' && !a.searchObserved,
    ).length,
    searchObserved: included.filter((a) => a.mode === 'search').length,
    modelOnly: included.filter((a) => a.mode === 'model-only').length,
    modeUnknown: included.filter((a) => !a.mode).length,
    ...(r.capture ? { suppliedText: included.length } : {}),
    citationAnswers: included.filter(citationEvidence).length,
  }
}

function signals(a: Answer, r: Research) {
  const rivals = Object.values(a.competitors)
  return {
    mention: !a.brand.mentioned && rivals.some((m) => m.mentioned),
    citation:
      !!r.brand.domain &&
      citationEvidence(a) &&
      !a.brand.cited &&
      rivals.some((m) => m.cited),
  }
}

function priorities(r: Research, weights: Map<string, number>) {
  const expected = r.samples ?? 1
  const rows = r.prompts.flatMap(({ text: prompt }) =>
    r.providers.map((provider) => {
      const subset = r.answers.filter(
        (a) => a.prompt === prompt && a.provider === provider,
      )
      const samples = new Set(subset.map((a) => a.sample ?? 1))
      const complete =
        subset.length === expected &&
        samples.size === expected &&
        [...samples].every((n) => n >= 1 && n <= expected)
      const value = weights.get(prompt) ?? null
      const citationAnswers = subset.filter(citationEvidence).length
      const measurable =
        !!r.brand.domain &&
        r.competitors.length > 0 &&
        r.competitors.every((c) => c.domain)
      const gaps = subset.map((a) => signals(a, r))
      const mentionGaps = r.competitors.length
        ? gaps.filter((g) => g.mention).length
        : null
      const citationGaps =
        measurable && citationAnswers
          ? gaps.filter((g) => g.citation).length
          : null
      const mentionRate =
        complete && mentionGaps !== null ? mentionGaps / expected : null
      const citationRate =
        complete && citationAnswers === expected && citationGaps !== null
          ? citationGaps / expected
          : null
      const strongest =
        mentionRate === null && citationRate === null
          ? null
          : Math.max(mentionRate ?? 0, citationRate ?? 0)
      const mode = subset[0]?.mode ?? null
      return {
        prompt,
        provider,
        mode,
        value,
        expected,
        answers: subset.length,
        complete,
        citationAnswers,
        mentionGaps,
        citationGaps,
        mentionGapRate: mentionRate === null ? null : round(mentionRate, 3),
        citationGapRate: citationRate === null ? null : round(citationRate, 3),
        strongestGapRate: strongest === null ? null : round(strongest, 3),
        priorityPoints:
          strongest === null || value === null
            ? null
            : round(strongest * value, 4),
        nextStep: !complete
          ? 'Repeat the missing or incomplete samples before ranking this pair.'
          : !r.competitors.length
            ? 'Add competitors to compare mention and citation gaps.'
            : citationRate !== null &&
                citationRate > 0 &&
                citationRate >= (mentionRate ?? 0)
              ? 'Review competitor citations and compare the supporting facts with your page.'
              : mentionRate
                ? 'Read the rival mentions in context and repeat the prompt before proposing an edit.'
                : citationRate === null
                  ? 'Check citation coverage before concluding there is no citation gap.'
                  : 'Keep this pair in the monitoring set.',
      }
    }),
  )
  rows.sort(
    (a, b) =>
      (b.priorityPoints ?? -1) - (a.priorityPoints ?? -1) ||
      (b.strongestGapRate ?? -1) - (a.strongestGapRate ?? -1) ||
      b.answers - a.answers ||
      a.prompt.localeCompare(b.prompt) ||
      a.provider.localeCompare(b.provider),
  )
  return {
    weightedPrompts: weights.size,
    method:
      'Per provider, multiply the supplied prompt value by the larger measurable competitor-only mention or domain-citation gap rate. Use unrounded rates. No score for incomplete schedules or missing values. Compare providers separately. Points express review priority, never traffic, revenue, lift or causation.',
    opportunities: rows,
  }
}

export function outreach(r: Research) {
  type Example = {
    prompt: string
    provider: string
    sample: number
    position: number
    url: string | null
  }
  const domains = new Map<
    string,
    { domain: string; answers: number; examples: Example[] }
  >()
  const tracked = [r.brand, ...r.competitors].map((e) => e.domain)
  for (const a of r.answers) {
    if (!citationEvidence(a)) continue
    const gap = signals(a, r)
    if (!gap.mention && !gap.citation) continue
    const seen = new Set<string>()
    for (const [i, source] of (a.evidence?.citedSources ?? []).entries()) {
      const domain = sourceDomain(source)
      if (
        !domain ||
        seen.has(domain) ||
        tracked.some((host) => onDomain(domain, host))
      )
        continue
      seen.add(domain)
      const row = domains.get(domain) ?? { domain, answers: 0, examples: [] }
      row.answers++
      domains.set(domain, row)
      if (row.examples.length >= 3) continue
      let url: string | null = null
      if (!isRedirectCitation(source.url)) {
        try {
          const u = new URL(webUrl(source.url))
          url = u.origin + u.pathname
          if (url.length > 512) url = null
        } catch {}
      }
      row.examples.push({
        prompt: a.prompt,
        provider: a.provider,
        sample: a.sample ?? 1,
        position: i + 1,
        url,
      })
    }
  }
  return [...domains.values()]
    .sort((a, b) => b.answers - a.answers || a.domain.localeCompare(b.domain))
    .slice(0, 50)
}
