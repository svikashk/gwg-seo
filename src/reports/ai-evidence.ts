/**
 * Pure analysis for AI answer research: evidence tiers per answer, sampling
 * statistics, share-of-voice spread, deterministic fact checks, and run
 * comparisons. Hashes cover the captured text, including any part beyond the excerpt.
 *
 * Evidence tiers (never merged):
 * - generatedUrls: URLs that appear only in the answer text. The model wrote
 *   them; nothing says it retrieved them. They may not exist.
 * - retrievedSources: sources the provider reports it retrieved for the answer
 *   (search results, grounding chunks), whether or not the answer used them.
 * - citedSources: sources the provider attached to specific spans of the
 *   answer (url_citation annotations, web_search_result_location citations,
 *   grounding supports).
 * - verifiedCitations: cited URLs this tool fetched and confirmed resolve to
 *   the brand domain. The optional exact page check is separate.
 */
import { createHash } from 'node:crypto'
import {
  type CitedSource,
  isRedirectCitation,
  type LlmMode,
  type LlmProvider,
  type Source,
} from '../providers/llm.js'
import { hostOf } from './ai-html.js'
import { hostOwner, mentionIndex, mentionOrder } from './entity-mentions.js'
import { disclosedTrace } from './query-trace.js'
import { round } from './shared.js'

export type Entity = { name: string; domain: string }
export type Sentiment = {
  label: 'positive' | 'neutral' | 'negative' | 'mixed' | 'unknown'
  method: 'model-judged'
  judge: string
}
export type Mention = {
  /** Textual evidence only. Missing in older snapshots. */
  matchedBy?: 'name' | 'domain' | 'both' | null
  mentioned: boolean
  /** Order of first mention among tracked entities in the answer text (1 = first). */
  position: number | null
  /** Domain is in citedSources (provider attached it to an answer span). */
  cited: boolean | null
  /** Domain is in retrievedSources. */
  retrieved?: boolean
  /** Domain appears only as a URL written in the answer text. */
  generated?: boolean
  /** A cited URL on this domain was fetched and confirmed; null when not checked. */
  verified?: boolean | null
  /** Rank of the first citation of this domain among the answer's cited sources, in answer order. */
  citationPosition?: number | null
  sentiment?: Sentiment
}
export type VerifiedCitation = {
  url: string
  finalUrl: string
  status: number
  /** Whether the final URL is the page given in input.page; null when no page was given. */
  matchesPage: boolean | null
}
export type AnswerEvidence = {
  generatedUrls: string[]
  retrievedSources: Source[]
  citedSources: CitedSource[]
  /** null when verification was not requested or citation evidence is insufficient. */
  verifiedCitations: VerifiedCitation[] | null
}
export type CaptureSurface =
  | 'chatgpt'
  | 'claude'
  | 'gemini'
  | 'perplexity'
  | 'google-ai-overview'
  | 'google-ai-mode'
  | 'copilot'
export type AnswerProvider =
  | LlmProvider
  | `${'manual' | 'fixture'}:${CaptureSurface}`
export type Answer = {
  prompt: string
  provider: AnswerProvider
  model: string
  mode?: LlmMode | 'manual'
  /** 1-based sample number for repeated runs of the same prompt and provider. */
  sample?: number
  brand: Mention
  competitors: Record<string, Mention>
  /** Domains of citedSources. */
  citedDomains: string[]
  /** URLs of citedSources. */
  citations: string[]
  excerpt: string
  /** SHA-256 over captured UTF-8 answer text before shortening the excerpt. */
  answerDigest?: string
  /** UTF-16 code units in that text. Earlier snapshots lack both fields. */
  answerLength?: number
  /** Sentences that mention the brand (for fact checks), at most 10. */
  brandSentences?: string[]
  evidence?: AnswerEvidence
  /** Search queries the provider reported; null when the provider reports none. Never inferred. */
  queryFanOut?: string[] | null
  queryTraceVersion?: 1
  queryTraceLimited?: boolean
  searchCalls?: number | null
  searchObserved?: boolean
  incomplete?: boolean
}

export type AnswerInput = {
  provider: AnswerProvider
  model: string
  mode: LlmMode | 'manual'
  text: string
  generatedUrls: string[]
  retrievedSources: Source[]
  citedSources: CitedSource[]
  searchQueries: string[] | null
  queryTraceLimited?: boolean
  searchCalls: number | null
  incomplete: boolean
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export { mentionIndex } from './entity-mentions.js'
/** Domain of a source: the provider-given domain for redirect URLs, else the host. */
export function sourceDomain(s: { url: string; domain?: string }) {
  return isRedirectCitation(s.url)
    ? s.domain
      ? hostOf(s.domain)
      : ''
    : hostOf(s.url)
}
export function onDomain(domain: string, entityDomain: string) {
  return (
    !!entityDomain &&
    !!domain &&
    (domain === entityDomain || domain.endsWith(`.${entityDomain}`))
  )
}

/** Sentences of an answer that mention the entity, trimmed and capped. */
export function sentencesMentioning(
  text: string,
  e: Entity,
  max = 10,
  competitors: Entity[] = [],
) {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(
      (s) =>
        s && mentionOrder(s, [e, ...competitors]).some((hit) => hit.e === e),
    )
    .slice(0, max)
    .map((s) => s.slice(0, 400))
}

// Reuse the same ownership rule for fresh responses and saved annotations.
export function sourceMatches(
  e: Entity,
  entities: Entity[],
  citedDomains: string[],
  retrievedDomains: string[],
  generatedDomains: string[],
) {
  const cIdx = citedDomains.findIndex((d) => hostOwner(d, entities) === e)
  return {
    cited: cIdx >= 0,
    retrieved: retrievedDomains.some((d) => hostOwner(d, entities) === e),
    generated: generatedDomains.some((d) => hostOwner(d, entities) === e),
    citationPosition: cIdx >= 0 ? cIdx + 1 : null,
  }
}
export function analyzeAnswer(
  prompt: string,
  answer: AnswerInput,
  brand: Entity,
  competitors: Entity[],
  sample = 1,
): Answer {
  const citedDomains = answer.citedSources.map(sourceDomain)
  const retrievedDomains = answer.retrievedSources.map(sourceDomain)
  const generatedDomains = answer.generatedUrls.map((u) => hostOf(u))
  const entities = [brand, ...competitors]
  const order = mentionOrder(answer.text, entities)
  const mention = (e: Entity): Mention => {
    const idx = order.findIndex((x) => x.e === e)
    return {
      mentioned: idx >= 0,
      matchedBy: order[idx]?.matchedBy ?? null,
      position: idx >= 0 ? idx + 1 : null,
      ...sourceMatches(
        e,
        entities,
        citedDomains,
        retrievedDomains,
        generatedDomains,
      ),
      verified: null,
    }
  }
  return {
    prompt,
    provider: answer.provider,
    model: answer.model,
    mode: answer.mode,
    sample,
    brand: mention(brand),
    competitors: Object.fromEntries(
      competitors.map((c) => [c.name, mention(c)]),
    ),
    citedDomains: [...new Set(citedDomains.filter(Boolean))].sort(),
    citations: answer.citedSources.map((s) => s.url),
    excerpt: answer.text.slice(0, 600),
    answerDigest: createHash('sha256').update(answer.text).digest('hex'),
    answerLength: answer.text.length,
    brandSentences: sentencesMentioning(answer.text, brand, 10, competitors),
    evidence: {
      generatedUrls: answer.generatedUrls,
      retrievedSources: answer.retrievedSources,
      citedSources: answer.citedSources,
      verifiedCitations: null,
    },
    queryFanOut: answer.searchQueries,
    ...(answer.mode === 'search' ? { queryTraceVersion: 1 as const } : {}),
    ...(answer.queryTraceLimited ? { queryTraceLimited: true } : {}),
    searchCalls: answer.searchCalls,
    searchObserved:
      answer.mode === 'search' &&
      (!!answer.searchCalls ||
        !!answer.searchQueries?.length ||
        !!answer.retrievedSources.length ||
        !!answer.citedSources.length),
    incomplete: answer.incomplete,
  }
}

// Search-enabled responses can be ungrounded. Keep them in raw evidence,
// but never interpret them as negative observations of a search surface.
export function countableAnswer(a: Answer) {
  return !a.incomplete && (a.mode !== 'search' || a.searchObserved === true)
}

// Empty collections do not say whether the provider exposed every source.
// A single unresolvable redirect can hide an entity, so fail closed there.
export function citationEvidence(a: Answer) {
  return (
    countableAnswer(a) &&
    a.mode === 'search' &&
    !!a.evidence?.citedSources?.length &&
    a.evidence.citedSources.every((s) => !!sourceDomain(s))
  )
}
function retrievalEvidence(a: Answer) {
  return (
    countableAnswer(a) &&
    a.mode === 'search' &&
    !!a.evidence?.retrievedSources?.length &&
    a.evidence.retrievedSources.every((s) => !!sourceDomain(s))
  )
}

// ------------------------------------------------------------------ sampling
export type Rates = {
  samples: number
  mentions: number
  mentionRate: number
  /** Samples with non-empty, attributable provider citation metadata. */
  citationSamples: number
  retrievalSamples: number
  /** Null unless every sample has attributable citation metadata. */
  citationRate: number | null
  /** Share of samples where it is in retrievedSources; null for runs without evidence tiers. */
  retrievedRate: number | null
  /** Share of samples where it appears only as a URL in the answer text; null for runs without evidence tiers. */
  generatedLinkRate: number | null
  /** Share of samples with a verified citation; null when verification was not run. */
  verifiedRate: number | null
  position: { mean: number; median: number; min: number; max: number } | null
  /** Share of samples that agree with the majority on mentioned / not mentioned. */
  agreement: number
  /** Mention rate between 20% and 80% (inclusive) over 2 or more samples. */
  unstable: boolean
}

export function rates(ms: Mention[], answers: Answer[], domain: string): Rates {
  const n = ms.length
  const mentioned = ms.filter((m) => m.mentioned)
  const positions = mentioned
    .map((m) => m.position)
    .filter((p): p is number => typeof p === 'number')
    .sort((a, b) => a - b)
  const withEvidence = answers.filter((a) => a.evidence).length
  const citationSamples = answers.filter(citationEvidence).length
  const retrievalSamples = answers.filter(retrievalEvidence).length
  const checked = ms.filter((m) => typeof m.verified === 'boolean')
  const share = (k: number) => (n ? round(k / n, 3) : 0)
  const mentionRate = share(mentioned.length)
  const mid = Math.floor(positions.length / 2)
  return {
    samples: n,
    mentions: mentioned.length,
    mentionRate,
    citationSamples,
    retrievalSamples,
    citationRate:
      domain && n && citationSamples === n
        ? share(ms.filter((m) => m.cited).length)
        : null,
    retrievedRate:
      domain && n && retrievalSamples === n
        ? share(ms.filter((m) => m.retrieved).length)
        : null,
    generatedLinkRate:
      domain && n && withEvidence === n
        ? share(ms.filter((m) => m.generated).length)
        : null,
    verifiedRate:
      domain && checked.length === n && n > 0 && citationSamples === n
        ? share(ms.filter((m) => m.verified === true).length)
        : null,
    position: positions.length
      ? {
          mean: round(
            positions.reduce((a, b) => a + b, 0) / positions.length,
            2,
          ),
          median:
            positions.length % 2
              ? (positions[mid] as number)
              : round(
                  ((positions[mid - 1] as number) +
                    (positions[mid] as number)) /
                    2,
                  2,
                ),
          min: positions[0] as number,
          max: positions[positions.length - 1] as number,
        }
      : null,
    agreement: n
      ? round(Math.max(mentioned.length, n - mentioned.length) / n, 3)
      : 0,
    unstable: n >= 2 && mentionRate >= 0.2 && mentionRate <= 0.8,
  }
}

export type SamplingRow = {
  prompt: string
  provider: AnswerProvider
  samples: number
  brand: Rates
  competitors: Record<string, Rates>
  /** Distinct provider-reported search queries across samples. Never inferred. */
  queryFanOut: string[] | null
  queryListTruncated?: true
}

/** Group answers by prompt and provider and compute sampling statistics. */
export function samplingStats(
  answers: Answer[],
  competitors: Entity[],
  brand: Entity,
): SamplingRow[] {
  const groups = new Map<string, Answer[]>()
  for (const a of answers) {
    if (!countableAnswer(a)) continue
    const k = `${a.provider}\u0000${a.prompt}`
    groups.set(k, [...(groups.get(k) ?? []), a])
  }
  return [...groups.values()].map((list) => {
    const first = list[0] as Answer
    const reported = [
      ...new Set(
        list
          .filter((a) => a.mode === 'search' && a.searchObserved)
          .flatMap((a) => disclosedTrace(a).queries.map(([q]) => q)),
      ),
    ]
    return {
      prompt: first.prompt,
      provider: first.provider,
      samples: list.length,
      brand: rates(
        list.map((a) => a.brand),
        list,
        brand.domain,
      ),
      competitors: Object.fromEntries(
        competitors.map((c) => [
          c.name,
          rates(
            list.map(
              (a) =>
                a.competitors[c.name] ?? {
                  mentioned: false,
                  position: null,
                  cited: false,
                },
            ),
            list,
            c.domain,
          ),
        ]),
      ),
      queryFanOut: reported.length ? reported.slice(0, 50) : null,
      ...(reported.length > 50 ? { queryListTruncated: true } : {}),
    }
  })
}

/**
 * Share of voice per entity computed separately for each provider and each
 * sample number, so the spread across providers and repeated samples is
 * visible next to the pooled figure.
 */
export function shareOfVoiceSpread(
  answers: Answer[],
  brand: Entity,
  competitors: Entity[],
) {
  const entities = [brand, ...competitors]
  const pick = (a: Answer, e: Entity) =>
    e === brand ? a.brand : a.competitors[e.name]
  const sov = (subset: Answer[]) => {
    const counts = entities.map(
      (e) => subset.filter((a) => pick(a, e)?.mentioned).length,
    )
    const total = counts.reduce((x, y) => x + y, 0)
    return counts.map((c) => (total ? round(c / total, 3) : null))
  }
  const providers = [...new Set(answers.map((a) => a.provider))].sort()
  const samples = [...new Set(answers.map((a) => a.sample ?? 1))].sort(
    (a, b) => a - b,
  )
  const byProvider = providers.map((p) =>
    sov(answers.filter((a) => a.provider === p)),
  )
  const bySample = samples.map((s) =>
    sov(answers.filter((a) => (a.sample ?? 1) === s)),
  )
  return entities.map((e, i) => {
    const sampleValues = bySample.map((v) => v[i] ?? null)
    const available = sampleValues.filter((v): v is number => v !== null)
    return {
      name: e.name,
      byProvider: Object.fromEntries(
        providers.map((p, j) => [p, byProvider[j]?.[i] ?? null]),
      ),
      bySample: Object.fromEntries(samples.map((n, i) => [n, sampleValues[i]])),
      sampleMin: available.length ? Math.min(...available) : null,
      sampleMax: available.length ? Math.max(...available) : null,
      citedShareOfVoice: (() => {
        if (!e.domain) return null
        const measurable = answers.filter(citationEvidence)
        const cited = entities.map(
          (x) => measurable.filter((a) => pick(a, x)?.cited).length,
        )
        const total = cited.reduce((x, y) => x + y, 0)
        return total ? round((cited[i] as number) / total, 3) : null
      })(),
    }
  })
}

// ---------------------------------------------------------------- fact check
export type Fact = { claim: string; correct: string; keywords?: string[] }
export type FactKind = 'money' | 'year' | 'number' | 'text'
export type FactVerdict =
  | 'supported'
  | 'contradicted'
  | 'mixed'
  | 'unclear'
  | 'not-stated'
  | 'brand-not-mentioned'

const STOP = new Set(
  'the a an and or of for to in on at by with from is are was were be been our its their this that what which who how does did do has have had about into than then there here when where why will would can could should your you they them it as per starts start starting'.split(
    ' ',
  ),
)
// A bare dollar sign is deliberately distinct from an explicit ISO currency.
// Comparing numbers without their unit can turn contradictory prices into
// apparent evidence. Unsupported or conflicting context stays unverified.
const currencyNames: Record<string, string> = {
  $: '$',
  dollar: '$',
  dollars: '$',
  us$: 'usd',
  ca$: 'cad',
  c$: 'cad',
  au$: 'aud',
  a$: 'aud',
  nz$: 'nzd',
  hk$: 'hkd',
  s$: 'sgd',
  '€': 'eur',
  euro: 'eur',
  euros: 'eur',
  '£': 'gbp',
  pound: 'gbp',
  pounds: 'gbp',
  '₹': 'inr',
  rupee: 'inr',
  rupees: 'inr',
}
function currencyOf(text: string) {
  const tags =
    text
      .toLowerCase()
      .replace(
        /\b(us|canadian|australian|new zealand|singapore)\s+dollars?\b/g,
        (_, region: string) =>
          ({
            us: 'usd',
            canadian: 'cad',
            australian: 'aud',
            'new zealand': 'nzd',
            singapore: 'sgd',
          })[region] ?? '',
      )
      .match(
        /\b(?:usd|eur|gbp|cad|aud|nzd|hkd|sgd|jpy|cny|inr|chf|dollars?|euros?|pounds?|rupees?)\b|\b(?:us|ca|c|au|a|nz|hk|s)\$|\p{Sc}/gu,
      ) ?? []
  const codes = new Set(tags.map((tag) => currencyNames[tag] ?? tag))
  if (
    codes.size > 1 &&
    [...codes].some((s) =>
      ['usd', 'cad', 'aud', 'nzd', 'hkd', 'sgd'].includes(s),
    )
  )
    codes.delete('$')
  return codes.size > 1 ? null : ([...codes][0] ?? '')
}
const YEAR = /\b(1[89]\d\d|20\d\d)\b/g
const NUMBER =
  /\d[\d,]*(?:\.\d+)?(?:\s*(thousand|million|billion|trillion|bn|mn|k|m|b)\b)?/gi
const scale: Record<string, number> = {
  thousand: 1e3,
  k: 1e3,
  million: 1e6,
  mn: 1e6,
  m: 1e6,
  billion: 1e9,
  bn: 1e9,
  b: 1e9,
  trillion: 1e12,
}
export function factKind(correct: string): FactKind {
  if (currencyOf(correct) !== '') return 'money'
  if (/^\s*(in\s+)?(1[89]\d\d|20\d\d)\s*$/i.test(correct)) return 'year'
  if (/\d/.test(correct)) return 'number'
  return 'text'
}
export function valuesOf(text: string, kind: FactKind): number[] {
  if (kind === 'year') return [...text.matchAll(YEAR)].map((m) => Number(m[1]))
  if (kind === 'text' || (kind === 'money' && !currencyOf(text))) return []
  const values: number[] = []
  for (const m of text.matchAll(NUMBER)) {
    const factor = m[1]?.toLowerCase()
    const raw = m[0]
      .slice(0, m[0].length - (factor?.length ?? 0))
      .trim()
      .replace(/,$/, '')
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(raw)) return []
    const value =
      Number(raw.replaceAll(',', '')) * (factor ? (scale[factor] ?? NaN) : 1)
    if (!Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER) return []
    values.push(value)
  }
  return values
}

const unitPatterns: RegExp[] = [
  /\b(?:per\s+|a\s+|each\s+)(?:month|mo)\b|\/\s*(?:mo|month)\b|\bmonthly\b/i,
  /\b(?:per\s+|a\s+|each\s+)(?:year|yr)\b|\/\s*(?:yr|year)\b|\b(?:annual(?:ly)?|yearly)\b/i,
  /(?:\bper\s+|\ba\s+|\/\s*)(?:week|wk)\b|\bweekly\b/i,
  /(?:\bper\s+|\ba\s+|\/\s*)day\b|\bdaily\b/i,
  /(?:\bper\s+|\ban\s+|\/\s*)(?:hour|hr)\b|\bhourly\b/i,
  /(?:\b(?:per|each)\s+|\/\s*)(?:seat|user|license)\b/i,
  /\b(?:one[- ]time|lifetime)\b/i,
  /%|\b(?:percent|per cent)\b/i,
  /\b(?:basis points?|bps)\b/i,
  /\bpercentage points?\b/i,
  /(?:\b|\d)(?:seconds?|secs?)\b/i,
  /(?:\b|\d)(?:milliseconds?|ms)\b/i,
  /(?:\b|\d)(?:minutes?|mins?)\b/i,
  /(?:\b|\d)(?:gb|gigabytes?)\b/i,
  /(?:\b|\d)(?:mb|megabytes?)\b/i,
  /\d\s*(?:hours?|hrs?)\b/i,
  /\d\s*days?\b/i,
  /\d\s*weeks?\b/i,
  /\d\s*(?:months?|mos?)\b/i,
  /\d\s*(?:years?|yrs?)\b/i,
  /\d\s*(?:thousand\s+|million\s+|billion\s+|[kmb]\s+)?(?:customers?|clients?)\b/i,
  /\d\s*(?:thousand\s+|million\s+|billion\s+|[kmb]\s+)?(?:employees?|people|staff|workers?)\b/i,
  /\d\s*(?:thousand\s+|million\s+|billion\s+|[kmb]\s+)?users?\b/i,
  /\d\s*(?:seats?|licenses?)\b/i,
]
function units(text: string) {
  return unitPatterns
    .map((pattern) => (pattern.test(text) ? '1' : '0'))
    .join('')
}
function incomparable(sentence: string, fact: Fact, kind: FactKind) {
  if (kind === 'text') return false
  if (kind === 'year' && [...sentence.matchAll(NUMBER)].length !== 1)
    return true
  const reference = `${fact.claim} ${fact.correct}`
  const expected = currencyOf(reference)
  const actual = currencyOf(sentence)
  if (expected === null || actual === null || expected !== actual) return true
  if (units(sentence) !== units(reference)) return true
  // Signed or qualified quantities, ranges and malformed suffixes are not
  // point estimates. Do not silently convert locale-specific decimals.
  const ambiguous =
    /[-−<>~±≈]\s*\p{Sc}?\s*\d|\b(?:about|around|approximately|at least|at most|more than|less than|up to|over|under|between)\b|\d\+|\d\s*(?:km|cm|kg|tb|pb)\b/iu
  return ambiguous.test(sentence) || ambiguous.test(fact.correct)
}
const same = (a: number, b: number) => Number.isFinite(a) && a === b

function factKeywords(fact: Fact, brand: Entity) {
  const brandWords = new Set(brand.name.toLowerCase().split(/\W+/))
  const words = fact.keywords?.length
    ? fact.keywords.map((k) => k.toLowerCase().trim())
    : fact.claim
        .toLowerCase()
        .split(/[^\p{L}]+/u)
        .filter(
          (w) =>
            (w.length >= 4 || /^(?:ceo|cto|cfo|coo|cmo|ipo)$/.test(w)) &&
            !STOP.has(w) &&
            !brandWords.has(w),
        )
  return [...new Set(words.filter(Boolean))].slice(0, 10)
}
function relevant(sentence: string, keywords: string[]) {
  if (!keywords.length) return true
  const s = sentence.toLowerCase()
  return keywords.some((k) => {
    const stem = k.length > 5 ? k.slice(0, Math.max(4, k.length - 3)) : k
    return new RegExp(`(^|[^\\p{L}])${escapeRegex(stem)}`, 'u').test(s)
  })
}

// Common English signals that even an exact match is unsafe to score.
// Apply to prices and years too, so "didn't cost $29" cannot contradict $30.
function ambiguousAssertion(sentence: string) {
  return (
    /[?？]|n['’]t\b|\b(?:not|never|no|neither|nor|without|cannot|formerly|previously|used to|once was|no longer|instead of|rather than)\b/i.test(
      sentence,
    ) ||
    /\b(?:deny|denies|denied|denying|rejects?|rejected|disputed?|disputes|refutes?|refuted|debunk(?:s|ed)?|myths?|lies?|misleading|fabricated|rumou?rs?|false(?:ly)?|inaccurate(?:ly)?|incorrect(?:ly)?|untrue|unconfirmed|unverified|wrong(?:ly)?|unclear|unknown|unsure|uncertain|whether|doubts?)\b/i.test(
      sentence,
    ) ||
    /\b(?:if|unless|suppose|assuming|might|may(?!,?\s+\d)|could|would|should|will|plans? to|expects? to|possibly|potentially|reportedly|allegedly|perhaps|probably|apparently|likely|seems?|appears?)\b/i.test(
      sentence,
    ) ||
    /\b(?:unlike|whereas|while|but|or|versus|vs|except|according to|compared (?:to|with))\b/i.test(
      sentence,
    )
  )
}

// Require a direct relation between two distinct spans. Mere co-occurrence
// accepts "Acme's partner is based in London" and "Acme is based in Paris
// and sells in London". Keep unfamiliar phrasing available for review.
function directTextMatch(
  sentence: string,
  brand: Entity,
  phrase: string,
  keywords: string[],
) {
  const text = sentence.normalize('NFC').replace(/\s+/g, ' ')
  const names = [brand.name, brand.domain]
    .filter(Boolean)
    .map((name) => escapeRegex(name.normalize('NFC')))
    .sort((a, b) => b.length - a.length)
  if (!names.length) return false
  const span = (pattern: string) =>
    new RegExp(
      `(?<![\\p{L}\\p{N}\\p{M}_-])(?:${pattern})(?![\\p{L}\\p{N}\\p{M}_-])`,
      'iu',
    )
  const entity = span(names.join('|')).exec(text)
  const value = span(escapeRegex(phrase.normalize('NFC'))).exec(text)
  if (!entity || !value) return false
  const [first, last] =
    entity.index < value.index ? [entity, value] : [value, entity]
  const end = first.index + first[0].length
  if (end > last.index) return false
  let bridge = text.slice(end, last.index)
  if (keywords.length) {
    const topic = span(
      keywords
        .map((word) => `${escapeRegex(word.normalize('NFC'))}(?:s|es|ed|ing)?`)
        .join('|'),
    )
    // "Acme is Alice's employer and its CEO is Bob" contains all three
    // terms. A remote role label cannot establish who holds the role.
    const prefix = text
      .slice(0, first.index)
      .trim()
      .replace(/\s+of$/i, '')
    const label = topic.exec(prefix)
    if (
      !topic.test(bridge) &&
      !topic.test(value[0]) &&
      !(label && label.index + label[0].length === prefix.length)
    )
      return false
    bridge = bridge.replace(topic, ' ')
  }
  // Quoted names and punctuation around a label are common in generated text.
  return (
    bridge
      .replace(/['’]s\b/gi, ' ')
      .replace(
        /\b(?:a|an|the|is|are|was|were|has|have|been|in|of|at|by|as|on|for|with|from|based|located|called|named|its|offers|provides)\b/gi,
        ' ',
      )
      .replace(/[\s:,*“”"'‘’()]/g, '').length === 0
  )
}

export type SentenceCheck = {
  sentence: string
  verdict: 'supports' | 'contradicts' | 'unclear'
  found: number[]
}

/**
 * Deterministic check of one fact against the sentences of one answer that
 * mention the brand. Numbers, years and prices are compared by exact value; free-text facts can only be supported (exact phrase) or unclear.
 */
export function checkFact(
  sentences: string[],
  fact: Fact,
  brand: Entity,
  brandMentioned: boolean,
  competitors: Entity[] = [],
): { verdict: FactVerdict; kind: FactKind; sentences: SentenceCheck[] } {
  const kind = factKind(fact.correct)
  if (!brandMentioned)
    return { verdict: 'brand-not-mentioned', kind, sentences: [] }
  const keywords = factKeywords(fact, brand)
  const expected = valuesOf(fact.correct, kind)[0]
  const phrase = fact.correct.toLowerCase().replace(/\s+/g, ' ').trim()
  const checks: SentenceCheck[] = []
  for (const sentence of sentences) {
    if (!relevant(sentence, keywords)) continue
    if (
      mentionIndex(sentence, brand) < 0 ||
      mentionOrder(sentence, [brand, ...competitors]).some(
        (hit) => hit.e !== brand,
      ) ||
      ambiguousAssertion(sentence) ||
      incomparable(sentence, fact, kind)
    ) {
      checks.push({ sentence, verdict: 'unclear', found: [] })
      continue
    }
    if (kind === 'text') {
      checks.push({
        sentence,
        verdict: directTextMatch(sentence, brand, phrase, keywords)
          ? 'supports'
          : 'unclear',
        found: [],
      })
      continue
    }
    const found = valuesOf(sentence, kind)
    if (!found.length || expected === undefined) {
      if (/\d/.test(sentence))
        checks.push({ sentence, verdict: 'unclear', found: [] })
      continue
    }
    checks.push({
      sentence,
      verdict:
        found.length !== 1 || valuesOf(fact.correct, kind).length !== 1
          ? 'unclear'
          : found.some((v) => same(v, expected))
            ? 'supports'
            : 'contradicts',
      found,
    })
  }
  const has = (v: SentenceCheck['verdict']) =>
    checks.some((c) => c.verdict === v)
  const verdict: FactVerdict =
    has('supports') && has('contradicts')
      ? 'mixed'
      : has('contradicts')
        ? 'contradicted'
        : has('supports')
          ? 'supported'
          : has('unclear')
            ? 'unclear'
            : 'not-stated'
  return { verdict, kind, sentences: checks.slice(0, 5) }
}

// --------------------------------------------------------------- comparisons
type RateDelta = {
  before: number | null
  after: number | null
  delta: number | null
}
const delta = (b: number | null, a: number | null): RateDelta => ({
  before: b,
  after: a,
  delta: a === null || b === null ? null : round(a - b, 3),
})

/** Per prompt and provider: how each evidence tier and sampling stat moved. */
export function compareSampling(before: SamplingRow[], after: SamplingRow[]) {
  const index = new Map(
    before.map((r) => [`${r.provider}\u0000${r.prompt}`, r]),
  )
  return after
    .filter((r) => index.has(`${r.provider}\u0000${r.prompt}`))
    .map((r) => {
      const b = index.get(`${r.provider}\u0000${r.prompt}`) as SamplingRow
      const competitorMentionRate = Object.fromEntries(
        Object.entries(r.competitors).map(([name, x]) => [
          name,
          delta(b.competitors[name]?.mentionRate ?? null, x.mentionRate),
        ]),
      )
      return {
        prompt: r.prompt,
        provider: r.provider,
        samplesBefore: b.samples,
        samplesAfter: r.samples,
        mentionRate: delta(b.brand.mentionRate, r.brand.mentionRate),
        citationRate: delta(b.brand.citationRate, r.brand.citationRate),
        retrievedRate: delta(b.brand.retrievedRate, r.brand.retrievedRate),
        generatedLinkRate: delta(
          b.brand.generatedLinkRate,
          r.brand.generatedLinkRate,
        ),
        verifiedRate: delta(b.brand.verifiedRate, r.brand.verifiedRate),
        meanPosition: delta(
          b.brand.position?.mean ?? null,
          r.brand.position?.mean ?? null,
        ),
        unstableBefore: b.brand.unstable,
        unstableAfter: r.brand.unstable,
        competitorMentionRate,
        /**
         * A review flag (not a significance test) requires both runs to have 3+
         * samples, neither was unstable, and the mention rate moved 0.5+.
         */
        largeObservedMove:
          b.samples >= 3 &&
          r.samples >= 3 &&
          !b.brand.unstable &&
          !r.brand.unstable &&
          Math.abs(r.brand.mentionRate - b.brand.mentionRate) >= 0.5,
      }
    })
}
