import {
  type LlmMode,
  type LlmProvider,
  MAX_SEARCHES_PER_ANSWER,
} from './llm.js'

/**
 * Static list prices used only to estimate a run's cost before any paid call.
 * Prices change: the date they were checked and each pricing page are in the
 * output so a reader can re-check them. Estimates are ranges, not quotes.
 */
export const PRICES_CHECKED = '2026-12-13'
export type PriceRow = {
  model: string
  inputPerMillion: number
  outputPerMillion: number
  /** USD per 1,000 searches (tool calls, grounded queries, or invocations). */
  searchPerThousand: number
  /** Free searches before the per-search fee applies, when the provider has a free allowance. */
  freeSearchNote?: string
  pricingPage: string
}
export const LLM_PRICES: Record<LlmProvider, PriceRow> = {
  openai: {
    model: 'gpt-6.2-sol',
    inputPerMillion: 2,
    outputPerMillion: 10,
    searchPerThousand: 10,
    pricingPage: 'https://developers.openai.com/api/docs/pricing',
  },
  anthropic: {
    model: 'claude-sonnet-5-5',
    inputPerMillion: 2,
    outputPerMillion: 10,
    searchPerThousand: 10,
    pricingPage: 'https://platform.claude.com/docs/en/about-claude/pricing',
  },
  perplexity: {
    model: 'perplexity/sonar',
    inputPerMillion: 0.25,
    outputPerMillion: 2.5,
    searchPerThousand: 2.5,
    pricingPage: 'https://docs.perplexity.ai/docs/agent-api/models',
  },
  gemini: {
    model: 'gemini-3.8-flash',
    inputPerMillion: 0.75,
    outputPerMillion: 3.75,
    searchPerThousand: 14,
    freeSearchNote:
      '5,000 free search requests per month shared across Gemini 3 and newer models; token prices listed through 2026-12-31 double from 2027-01-01',
    pricingPage: 'https://aistudio.google.com/docs/pricing',
  },
}
/** DataForSEO Google AI surfaces, USD per prompt. */
export const DATAFORSEO_PRICES = {
  aiOverview: {
    low: 0.002,
    high: 0.004,
    note: 'Live Google organic SERP (depth 10) plus $0.002 for load_async_ai_overview; DataForSEO reports the exact cost per task',
    pricingPage:
      'https://docs.dataforseo.com/v3/serp/google/organic/live/advanced/',
  },
  aiMode: {
    low: 0.004,
    high: 0.004,
    note: 'Google AI Mode live SERP; $0.004 is the task cost in the documentation example',
    pricingPage:
      'https://docs.dataforseo.com/v3/serp/google/ai_mode/live/advanced/',
  },
}

/** Per-call usage assumptions behind the low and high ends of a range. */
const ASSUME = {
  search: {
    low: { input: 1_000, output: 300, searches: 1 },
    high: { input: 25_000, output: 1_500, searches: MAX_SEARCHES_PER_ANSWER },
  },
  'model-only': {
    low: { input: 100, output: 300, searches: 0 },
    high: { input: 400, output: 1_500, searches: 0 },
  },
} as const

export type CostLine = {
  provider: LlmProvider | 'dataforseo'
  purpose: string
  model: string
  calls: number
  low: number
  high: number
  priceKnown: boolean
  pricingPage: string
}
export type CostEstimate = {
  currency: 'USD'
  pricesChecked: string
  paidCalls: number
  low: number
  high: number
  lines: CostLine[]
  assumptions: string[]
}

const usd = (n: number) => Math.round(n * 10000) / 10000

export function llmCallCost(
  provider: LlmProvider,
  model: string,
  mode: LlmMode,
  calls: number,
  purpose: string,
  maxSearches = MAX_SEARCHES_PER_ANSWER,
  now = new Date(),
): CostLine {
  const p = LLM_PRICES[provider]
  const a = ASSUME[mode]
  const multiplier =
    provider === 'gemini' && now.getTime() >= Date.UTC(2027, 0, 1) ? 2 : 1
  const high =
    mode === 'search' && ['openai', 'anthropic'].includes(provider)
      ? { ...a.high, searches: maxSearches }
      : a.high
  const one = (x: { input: number; output: number; searches: number }) =>
    (multiplier * x.input * p.inputPerMillion) / 1e6 +
    (multiplier * x.output * p.outputPerMillion) / 1e6 +
    (x.searches * p.searchPerThousand) / 1000
  const searchLow =
    provider === 'gemini' && mode === 'search'
      ? { ...a.low, searches: 0 }
      : a.low
  return {
    provider,
    purpose,
    model,
    calls,
    low: usd(one(searchLow) * calls),
    high: usd(one(high) * calls),
    priceKnown: model === p.model,
    pricingPage: p.pricingPage,
  }
}

export function totalCost(lines: CostLine[]): CostEstimate {
  return {
    currency: 'USD',
    pricesChecked: PRICES_CHECKED,
    paidCalls: lines.reduce((n, l) => n + l.calls, 0),
    low: usd(lines.reduce((n, l) => n + l.low, 0)),
    high: usd(lines.reduce((n, l) => n + l.high, 0)),
    lines,
    assumptions: [
      `List prices checked ${PRICES_CHECKED}; see each line's pricingPage.`,
      `Search answers: low end 1 search, 1,000 input and 300 output tokens; high end ${MAX_SEARCHES_PER_ANSWER} searches (configured maximum for OpenAI and Anthropic), 25,000 input tokens (search results count as input) and 1,500 output tokens.`,
      'Model-only answers and judge calls: 100 to 400 input and 300 to 1,500 output tokens, no searches.',
      'Gemini low end assumes the free monthly search allowance. Its published token rates double on 2027-01-01. These are example scenarios, not spending limits.',
      'Lines with priceKnown false use the default model prices because the chosen model is not in the table.',
    ],
  }
}
