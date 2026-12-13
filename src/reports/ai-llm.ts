import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  type Finding,
  failure,
  GwgError,
  type Report,
  report,
} from '../model.js'
import {
  askLlm,
  configuredProviders,
  isRedirectCitation,
  LLM_PROVIDERS,
  type LlmProvider,
} from '../providers/llm.js'
import { hostOf } from './ai-html.js'
import { define, type RunContext, round } from './shared.js'

const MAX_PROMPTS = 25
const MAX_CALLS = 75

const competitor = z.union([
  z.string().min(1).max(120),
  z.strictObject({
    name: z.string().min(1).max(120),
    domain: z.string().max(253).optional(),
  }),
])
const researchFields = {
  brand: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe('Brand or person name to look for'),
  domain: z
    .string()
    .max(253)
    .optional()
    .describe('Brand domain, e.g. example.com'),
  category: z
    .string()
    .max(200)
    .optional()
    .describe('Used to generate prompts when none are supplied'),
  competitors: z.array(competitor).max(10).optional(),
  prompts: z.array(z.string().min(3).max(1000)).max(MAX_PROMPTS).optional(),
  providers: z
    .array(z.enum(['openai', 'anthropic', 'perplexity', 'gemini']))
    .min(1)
    .max(4)
    .optional(),
  models: z
    .strictObject({
      openai: z.string().max(100).optional(),
      anthropic: z.string().max(100).optional(),
      perplexity: z.string().max(100).optional(),
      gemini: z
        .string()
        .max(100)
        .optional()
        .describe('Gemini model (default gemini-2.5-flash, or GEMINI_MODEL)'),
    })
    .optional(),
  allowPaid: z
    .boolean()
    .optional()
    .describe(
      'Must be true: each prompt is a paid call to each provider using your API keys',
    ),
}
const snapshotField = {
  snapshot: z
    .string()
    .regex(/^snapshot-[a-z0-9-]+$/i)
    .optional()
    .describe(
      'Reuse a saved ai.prompt-run or ai.prompt-changes snapshot instead of paying for new calls',
    ),
}

type Entity = { name: string; domain: string }
type Mention = { mentioned: boolean; position: number | null; cited: boolean }
export type Answer = {
  prompt: string
  provider: LlmProvider
  model: string
  brand: Mention
  competitors: Record<string, Mention>
  citedDomains: string[]
  citations: string[]
  excerpt: string
}
export type Research = {
  brand: Entity
  competitors: Entity[]
  providers: LlmProvider[]
  prompts: { text: string; generated: boolean }[]
  promptSetKey: string
  answers: Answer[]
  failures: { prompt: string; provider: LlmProvider; code: string }[]
}

function entity(value: string | { name: string; domain?: string }): Entity {
  return typeof value === 'string'
    ? { name: value.trim(), domain: '' }
    : {
        name: value.name.trim(),
        domain: value.domain ? hostOf(value.domain) : '',
      }
}
function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
/** First character offset where the entity name or domain appears, or -1. */
export function mentionIndex(textValue: string, e: Entity) {
  const hits: number[] = []
  for (const needle of [e.name, e.domain].filter(Boolean)) {
    const m = new RegExp(
      `(^|[^\\p{L}\\p{N}])${escapeRegex(needle)}(?=$|[^\\p{L}\\p{N}])`,
      'iu',
    ).exec(textValue)
    if (m) hits.push(m.index + (m[1]?.length ?? 0))
  }
  return hits.length ? Math.min(...hits) : -1
}
function citedBy(domains: string[], e: Entity) {
  return (
    !!e.domain &&
    domains.some((d) => d === e.domain || d.endsWith(`.${e.domain}`))
  )
}

export function generatePrompts(category: string, competitors: Entity[]) {
  const prompts = [
    `What are the best ${category} options right now?`,
    `Which ${category} would you recommend for a small team, and why?`,
    `What should I look for when choosing a ${category}?`,
    `List the leading ${category} providers and what each is known for.`,
  ]
  for (const c of competitors.slice(0, 5))
    prompts.push(`What are the best alternatives to ${c.name}?`)
  return prompts
}

export function analyzeAnswer(
  prompt: string,
  answer: {
    provider: LlmProvider
    model: string
    text: string
    citations: string[]
    sourceDomains?: string[]
  },
  brand: Entity,
  competitors: Entity[],
): Answer {
  const domains = [
    ...new Set([
      ...answer.citations
        .filter((u) => !isRedirectCitation(u))
        .map((u) => hostOf(u)),
      ...(answer.sourceDomains ?? []).map((d) => hostOf(d)),
    ]),
  ].sort()
  const all = [brand, ...competitors].map((e) => ({
    e,
    i: mentionIndex(answer.text, e),
  }))
  const order = all.filter((x) => x.i >= 0).sort((a, b) => a.i - b.i)
  const position = (e: Entity) => {
    const idx = order.findIndex((x) => x.e === e)
    return idx >= 0 ? idx + 1 : null
  }
  const mention = (e: Entity): Mention => {
    const p = position(e)
    return { mentioned: p !== null, position: p, cited: citedBy(domains, e) }
  }
  return {
    prompt,
    provider: answer.provider,
    model: answer.model,
    brand: mention(brand),
    competitors: Object.fromEntries(
      competitors.map((c) => [c.name, mention(c)]),
    ),
    citedDomains: domains.slice(0, 30),
    citations: answer.citations.slice(0, 30),
    excerpt: answer.text.slice(0, 600),
  }
}

type ResearchInput = {
  brand?: string
  domain?: string
  category?: string
  competitors?: (string | { name: string; domain?: string })[]
  prompts?: string[]
  providers?: LlmProvider[]
  models?: Partial<Record<LlmProvider, string>>
  allowPaid?: boolean
  snapshot?: string
}

async function runResearch(input: ResearchInput, ctx: RunContext) {
  if (!input.brand)
    throw new GwgError(
      'INVALID_INPUT',
      'brand is required unless snapshot is supplied.',
    )
  const brand = {
    name: input.brand.trim(),
    domain: input.domain ? hostOf(input.domain) : '',
  }
  const competitors = (input.competitors ?? []).map(entity)
  let prompts: { text: string; generated: boolean }[]
  if (input.prompts?.length)
    prompts = input.prompts.map((t) => ({ text: t.trim(), generated: false }))
  else if (input.category)
    prompts = generatePrompts(input.category, competitors).map((t) => ({
      text: t,
      generated: true,
    }))
  else
    throw new GwgError(
      'INVALID_INPUT',
      'Supply prompts, or a category to generate them.',
    )
  prompts = prompts.slice(0, MAX_PROMPTS)
  const providers = input.providers?.length
    ? [...new Set(input.providers)]
    : configuredProviders(ctx.env)
  if (!providers.length)
    throw new GwgError(
      'CREDENTIAL_MISSING',
      'Set at least one of ANTHROPIC_API_KEY, OPENAI_API_KEY, PERPLEXITY_API_KEY, or GEMINI_API_KEY.',
    )
  if (input.allowPaid !== true)
    throw new GwgError(
      'PAID_CONFIRMATION',
      `This runs ${prompts.length * providers.length} paid model calls (${prompts.length} prompts x ${providers.length} providers) on your API keys. Re-run with allowPaid: true to confirm.`,
    )
  if (prompts.length * providers.length > MAX_CALLS)
    throw new GwgError(
      'INVALID_INPUT',
      `At most ${MAX_CALLS} calls per run; reduce prompts or providers.`,
    )
  const reasons: string[] = []
  const answers: Answer[] = []
  const failures: Research['failures'] = []
  for (const prompt of prompts)
    for (const provider of LLM_PROVIDERS.filter((p) => providers.includes(p))) {
      try {
        const answer = await askLlm(
          provider,
          prompt.text,
          input.models?.[provider],
          ctx,
        )
        answers.push(analyzeAnswer(prompt.text, answer, brand, competitors))
      } catch (error) {
        const f = failure(error)
        if (f.code === 'CREDENTIAL_MISSING') throw error
        failures.push({ prompt: prompt.text, provider, code: f.code })
      }
    }
  if (failures.length)
    reasons.push(
      'Some prompts failed for some providers; see failures. Failed calls are not counted as non-mentions.',
    )
  if (providers.includes('gemini'))
    reasons.push(
      'Gemini answers use Grounding with Google Search, which Google bills per grounded prompt beyond the free tier. Gemini returns redirect links for sources, so cited domains come from the source titles Google supplies.',
    )
  const promptSetKey = createHash('sha256')
    .update(
      JSON.stringify([
        brand.name.toLowerCase(),
        [...providers].sort(),
        prompts.map((p) => p.text).sort(),
      ]),
    )
    .digest('hex')
    .slice(0, 16)
  const research: Research = {
    brand,
    competitors,
    providers,
    prompts,
    promptSetKey,
    answers,
    failures,
  }
  return { research, reasons }
}

const SAMPLE_NOTE =
  'Model answers vary between runs, accounts, locations, and model versions. One run is a sample, not a measurement of visibility. Answer text is untrusted model output.'

async function loadSnapshot(id: string, ctx: RunContext): Promise<Research> {
  if (!ctx.store)
    throw new GwgError('STORE_UNAVAILABLE', 'Snapshots need local storage.')
  const saved = await ctx.store.read<Report<Research>>(id)
  if (
    !saved ||
    !['ai.prompt-run', 'ai.prompt-changes'].includes(saved.id) ||
    !Array.isArray(saved.data?.answers)
  )
    throw new GwgError(
      'SNAPSHOT_MISSING',
      'Snapshot was not found or is not an AI mention research result.',
    )
  return saved.data
}
async function obtain(input: ResearchInput, ctx: RunContext) {
  if (input.snapshot)
    return {
      research: await loadSnapshot(input.snapshot, ctx),
      reasons: [
        `Reused snapshot ${input.snapshot}; no new model calls were made.`,
      ],
    }
  return runResearch(input, ctx)
}

function mentionFindings(r: Research) {
  const findings: Finding[] = []
  for (const a of r.answers)
    if (!a.brand.mentioned)
      findings.push({
        code: 'brand-not-mentioned',
        severity: 'review',
        url: r.brand.domain ? `https://${r.brand.domain}/` : '',
        observation: `${a.provider} (${a.model}) did not mention ${r.brand.name} for: ${a.prompt}`,
        verify:
          'Re-run the prompt a few times before acting; single answers vary.',
      })
  return findings
}

const mentionResearch = define({
  id: 'ai.prompt-run',
  category: 'ai',
  requires: ['llm'],
  description:
    'Ask OpenAI, Anthropic, Perplexity, and/or Gemini (grounded with Google Search) a set of prompts (supplied, or generated from a category and competitors) and record whether the brand, its domain, and each competitor are mentioned or cited. Paid calls on your keys; requires allowPaid: true. Max 25 prompts.',
  schema: z.strictObject(researchFields),
  run: async (input, ctx) => {
    const { research, reasons } = await runResearch(input, ctx)
    const result = report(
      'ai.prompt-run',
      research,
      [SAMPLE_NOTE, ...reasons],
      mentionFindings(research),
    )
    if (!research.answers.length) result.coverage.status = 'unavailable'
    return result
  },
})

type Pair = { key: string; prompt: string; provider: string; answer: Answer }
function pairs(r: Research): Map<string, Pair> {
  return new Map(
    r.answers.map((a) => {
      const key = `${a.provider}\u0000${a.prompt}`
      return [key, { key, prompt: a.prompt, provider: a.provider, answer: a }]
    }),
  )
}

const promptObservations = define({
  id: 'ai.prompt-changes',
  category: 'ai',
  requires: ['llm', 'snapshots'],
  description:
    'Run (or load) an ai.prompt-run prompt set, save it as a local snapshot, and compare it with the previous saved run of the same prompt set: gained and lost brand mentions, brand citations, and competitor mentions.',
  schema: z.strictObject({ ...researchFields, ...snapshotField }),
  run: async (input, ctx) => {
    if (!ctx.store)
      throw new GwgError(
        'STORE_UNAVAILABLE',
        'This report needs local snapshot storage.',
      )
    const { research, reasons } = await obtain(input, ctx)
    let previousId = ''
    let previous: Research | undefined
    const ids = (await ctx.store.ids('snapshot-')).sort().reverse()
    for (const id of ids.slice(0, 500)) {
      if (id === input.snapshot) continue
      const saved = await ctx.store
        .read<Report<Research>>(id)
        .catch(() => undefined)
      if (
        saved?.id === 'ai.prompt-changes' &&
        saved.data?.promptSetKey === research.promptSetKey
      ) {
        previousId = id
        previous = saved.data
        break
      }
    }
    const changes = {
      brandMentionGained: [] as { prompt: string; provider: string }[],
      brandMentionLost: [] as { prompt: string; provider: string }[],
      brandCitationGained: [] as { prompt: string; provider: string }[],
      brandCitationLost: [] as { prompt: string; provider: string }[],
      competitorMentionGained: [] as {
        prompt: string
        provider: string
        competitor: string
      }[],
      competitorMentionLost: [] as {
        prompt: string
        provider: string
        competitor: string
      }[],
      newPairs: 0,
      missingPairs: 0,
    }
    if (previous) {
      const before = pairs(previous),
        after = pairs(research)
      for (const [key, now] of after) {
        const then = before.get(key)
        if (!then) {
          changes.newPairs++
          continue
        }
        const ref = { prompt: now.prompt, provider: now.provider }
        if (now.answer.brand.mentioned && !then.answer.brand.mentioned)
          changes.brandMentionGained.push(ref)
        if (!now.answer.brand.mentioned && then.answer.brand.mentioned)
          changes.brandMentionLost.push(ref)
        if (now.answer.brand.cited && !then.answer.brand.cited)
          changes.brandCitationGained.push(ref)
        if (!now.answer.brand.cited && then.answer.brand.cited)
          changes.brandCitationLost.push(ref)
        for (const [name, m] of Object.entries(now.answer.competitors)) {
          const was = then.answer.competitors[name]?.mentioned ?? false
          if (m.mentioned && !was)
            changes.competitorMentionGained.push({ ...ref, competitor: name })
          if (!m.mentioned && was)
            changes.competitorMentionLost.push({ ...ref, competitor: name })
        }
      }
      for (const key of before.keys())
        if (!after.has(key)) changes.missingPairs++
    } else
      reasons.push(
        'No earlier run of this prompt set was found; this run is the baseline.',
      )
    const findings: Finding[] = changes.brandMentionLost.map((c) => ({
      code: 'brand-mention-lost',
      severity: 'review' as const,
      url: research.brand.domain ? `https://${research.brand.domain}/` : '',
      observation: `${c.provider} mentioned ${research.brand.name} previously but not now for: ${c.prompt}`,
      verify:
        'Re-run the prompt several times; treat a single change as noise until it repeats.',
    }))
    const result = report(
      'ai.prompt-changes',
      { ...research, previousSnapshot: previousId, changes },
      [SAMPLE_NOTE, ...reasons],
      findings,
    )
    if (!research.answers.length) result.coverage.status = 'unavailable'
    const saved = await ctx.store.save(result)
    ;(result.data as Record<string, unknown>).savedSnapshot = saved
    return result
  },
})

function rates(
  research: Research,
  provider: string | null,
  e: Entity,
  pick: (a: Answer) => Mention | undefined,
) {
  const answers = research.answers.filter(
    (a) => provider === null || a.provider === provider,
  )
  const ms = answers.map(pick).filter((m): m is Mention => !!m)
  const mentioned = ms.filter((m) => m.mentioned)
  const positions = mentioned.map((m) => m.position ?? 0)
  return {
    name: e.name,
    answers: answers.length,
    mentions: mentioned.length,
    mentionRate: answers.length
      ? round(mentioned.length / answers.length, 3)
      : 0,
    citations: ms.filter((m) => m.cited).length,
    citationRate: answers.length
      ? round(ms.filter((m) => m.cited).length / answers.length, 3)
      : 0,
    averagePosition: positions.length
      ? round(positions.reduce((a, b) => a + b, 0) / positions.length, 2)
      : null,
  }
}

const scorecard = define({
  id: 'ai.visibility-score',
  category: 'ai',
  requires: ['llm', 'snapshots'],
  description:
    'Share-of-voice scorecard from an ai.prompt-run run (new or saved): mention rate, citation rate, and average mention position per provider for the brand and each competitor.',
  schema: z.strictObject({ ...researchFields, ...snapshotField }),
  run: async (input, ctx) => {
    const { research, reasons } = await obtain(input, ctx)
    const entities = [research.brand, ...research.competitors]
    const pickFor = (e: Entity) => (a: Answer) =>
      e === research.brand ? a.brand : a.competitors[e.name]
    const scopes = [null, ...research.providers]
    const table = scopes.map((provider) => {
      const rows = entities.map((e) => rates(research, provider, e, pickFor(e)))
      const totalMentions = rows.reduce((n, r) => n + r.mentions, 0)
      return {
        provider: provider ?? 'all',
        entities: rows.map((r) => ({
          ...r,
          shareOfVoice: totalMentions
            ? round(r.mentions / totalMentions, 3)
            : 0,
        })),
      }
    })
    const overall = table[0]?.entities ?? []
    const brandRow = overall[0]
    const findings: Finding[] = []
    const leader = [...overall].sort((a, b) => b.mentions - a.mentions)[0]
    if (
      brandRow &&
      leader &&
      leader !== brandRow &&
      leader.mentions > brandRow.mentions
    )
      findings.push({
        code: 'share-of-voice-behind',
        severity: 'review',
        url: research.brand.domain ? `https://${research.brand.domain}/` : '',
        observation: `${leader.name} was mentioned in ${leader.mentions} answers vs ${brandRow.mentions} for ${brandRow.name}.`,
        verify:
          'Run ai.competitor-gaps to see which prompts and cited sources favour the competitor; repeat runs before drawing conclusions.',
      })
    const result = report(
      'ai.visibility-score',
      {
        brand: research.brand,
        promptSetKey: research.promptSetKey,
        prompts: research.prompts.length,
        answers: research.answers.length,
        scorecard: table,
      },
      [
        SAMPLE_NOTE,
        ...reasons,
        'Share of voice is mentions divided by all tracked-entity mentions in the same answers; untracked brands are ignored.',
      ],
      findings,
    )
    if (!research.answers.length) result.coverage.status = 'unavailable'
    return result
  },
})

const geoGaps = define({
  id: 'ai.competitor-gaps',
  category: 'ai',
  requires: ['llm', 'snapshots'],
  description:
    'From an ai.prompt-run run (new or saved), list prompts where competitors are mentioned or cited but the brand is not, with the domains and URLs those answers cited as sources to review.',
  schema: z.strictObject({ ...researchFields, ...snapshotField }),
  run: async (input, ctx) => {
    const { research, reasons } = await obtain(input, ctx)
    const gaps = research.answers
      .filter((a) => !a.brand.mentioned && !a.brand.cited)
      .map((a) => {
        const winners = Object.entries(a.competitors)
          .filter(([, m]) => m.mentioned || m.cited)
          .map(([name, m]) => ({
            name,
            mentioned: m.mentioned,
            cited: m.cited,
            position: m.position,
          }))
        return {
          prompt: a.prompt,
          provider: a.provider,
          model: a.model,
          competitors: winners,
          citedDomains: a.citedDomains,
          citations: a.citations,
        }
      })
      .filter((g) => g.competitors.length)
      .sort(
        (a, b) =>
          b.competitors.length - a.competitors.length ||
          a.prompt.localeCompare(b.prompt) ||
          a.provider.localeCompare(b.provider),
      )
    const domainCounts = new Map<string, number>()
    for (const g of gaps)
      for (const d of g.citedDomains)
        domainCounts.set(d, (domainCounts.get(d) ?? 0) + 1)
    const sources = [...domainCounts.entries()]
      .filter(([d]) => d !== research.brand.domain)
      .map(([domain, answers]) => ({ domain, answers }))
      .sort((a, b) => b.answers - a.answers || a.domain.localeCompare(b.domain))
      .slice(0, 50)
    const findings: Finding[] = gaps.slice(0, 25).map((g) => ({
      code: 'geo-gap',
      severity: 'review' as const,
      url: research.brand.domain ? `https://${research.brand.domain}/` : '',
      observation: `${g.provider} named ${g.competitors.map((c) => c.name).join(', ')} but not ${research.brand.name} for: ${g.prompt}`,
      verify: `Read the cited sources${g.citedDomains.length ? ` (${g.citedDomains.slice(0, 5).join(', ')})` : ''} and check whether your brand is absent or misdescribed there; re-run to confirm the pattern.`,
    }))
    const result = report(
      'ai.competitor-gaps',
      {
        brand: research.brand,
        promptSetKey: research.promptSetKey,
        answers: research.answers.length,
        gaps,
        citedSources: sources,
      },
      [
        SAMPLE_NOTE,
        ...reasons,
        'Cited sources are what the provider returned or linked; they are leads to review, not confirmed ranking factors.',
      ],
      findings,
    )
    if (!research.answers.length) result.coverage.status = 'unavailable'
    return result
  },
})

export const llmReports = [
  mentionResearch,
  promptObservations,
  scorecard,
  geoGaps,
]
