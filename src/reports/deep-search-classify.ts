/**
 * Human vs AI-agent query classifier for Search Console queries.
 *
 * LLM agents with web search send Google long, prompt-shaped queries: imperative
 * instructions, search operators, enumerations of entities, and years. They
 * almost never click. Humans send short keyword strings and do click. Each
 * signal below adds (agent) or subtracts (human) a documented weight; the sum is
 * compared with two thresholds. Deterministic and explainable: every result
 * lists the signals that fired. This is a heuristic, not ground truth.
 */

export type QueryMetrics = {
  clicks?: number
  impressions?: number
  position?: number
}
export type Audience = 'human' | 'agent' | 'uncertain'
export type Signal = { id: string; weight: number; detail: string }
export type Classification = {
  audience: Audience
  score: number
  signals: Signal[]
}
export type ClassifierOptions = {
  /** Score at or above which a query is classified as agent. */
  agentThreshold?: number
  /** Score at or below which a query is classified as human. */
  humanThreshold?: number
}

export const CLASSIFIER_DEFAULTS = {
  agentThreshold: 3,
  humanThreshold: 0.5,
} as const

/** The signal catalog, for documentation and reports. */
export const SIGNALS: { id: string; weight: string; rule: string }[] = [
  { id: 'long-query', weight: '+1 / +2', rule: '7-9 words: +1; 10+ words: +2' },
  {
    id: 'very-long-query',
    weight: '+1',
    rule: '16+ words (on top of long-query)',
  },
  {
    id: 'search-operator',
    weight: '+3',
    rule: 'site:, intitle:, inurl:, filetype:, quoted phrase, uppercase OR/AND, or -exclusion (the short-query penalty is skipped)',
  },
  {
    id: 'imperative-start',
    weight: '+2',
    rule: 'Starts with an instruction verb (list, compare, find, give, explain, summarize, provide, identify, recommend, research, analyze...) and has 4+ words',
  },
  {
    id: 'prompt-grammar',
    weight: '+1.5',
    rule: '"what/which are the best/top/most ... for ...", or phrases like "comprehensive", "detailed", "list of", "pros and cons", "comparison of", "overview of"',
  },
  {
    id: 'second-person',
    weight: '+1.5',
    rule: 'Addresses an assistant: "can you", "please", "i need", "help me", "you"',
  },
  {
    id: 'enumeration',
    weight: '+1.5',
    rule: '2+ separators between entities (commas, " vs ", " or ", "/", and the closing "and" of a comma list)',
  },
  {
    id: 'structured-punctuation',
    weight: '+1',
    rule: 'Colons (outside operators), semicolons, parentheses or brackets',
  },
  {
    id: 'year-qualifier',
    weight: '+1',
    rule: 'A year (20xx) in a query of 6+ words',
  },
  {
    id: 'long-question',
    weight: '+1',
    rule: 'Starts with a question word and has 12+ words, or ends with "?" and has 8+ words',
  },
  {
    id: 'zero-click-long',
    weight: '+1',
    rule: '20+ impressions, 0 clicks, 6+ words (needs metrics)',
  },
  {
    id: 'short-query',
    weight: '-2 / -1',
    rule: '1-3 words: -2; 4-5 words: -1',
  },
  { id: 'local-intent', weight: '-1', rule: '"near me" or "open now"' },
  {
    id: 'has-clicks',
    weight: '-1 / -2',
    rule: 'Any click: -1; CTR of 5%+ on 10+ impressions: -2 (needs metrics)',
  },
]

const IMPERATIVE =
  /^(list|compare|find|give|show|explain|summari[sz]e|provide|identify|recommend|research|analy[sz]e|describe|outline|generate|create|write|evaluate|search|look up|tell)\b/
const PROMPT_GRAMMAR =
  /\b(what|which) (are|is) the (best|top|most|leading|main|biggest)\b.*\b(for|in|to)\b|\b(comprehensive|detailed|in-depth|list of|pros and cons|comparison of|overview of|step by step guide to|examples of .+ (for|in))\b/
const SECOND_PERSON = /\b(can you|could you|please|i need|i want|help me|you)\b/
const OPERATOR =
  /(^|\s)(site|intitle|inurl|intext|filetype|allintitle|related):\S|"[^"]+"|\s(OR|AND)\s|(^|\s)-\w/
const QUESTION_START =
  /^(what|which|how|why|who|when|where|is|are|does|do|can|should)\b/

export function classifyQuery(
  query: string,
  metrics: QueryMetrics = {},
  options: ClassifierOptions = {},
): Classification {
  const agentThreshold =
    options.agentThreshold ?? CLASSIFIER_DEFAULTS.agentThreshold
  const humanThreshold =
    options.humanThreshold ?? CLASSIFIER_DEFAULTS.humanThreshold
  const raw = query.trim().slice(0, 4096)
  const lower = raw.toLowerCase()
  const words = lower.split(/\s+/).filter(Boolean)
  const n = words.length
  const signals: Signal[] = []
  const add = (id: string, weight: number, detail: string) =>
    signals.push({ id, weight, detail })

  if (n >= 10) add('long-query', 2, `${n} words`)
  else if (n >= 7) add('long-query', 1, `${n} words`)
  if (n >= 16) add('very-long-query', 1, `${n} words`)
  // Operators are case-sensitive for OR/AND, so test the raw string. Operator
  // syntax is decisive on its own, so short operator queries are not
  // penalized as short.
  const operator = OPERATOR.test(raw)
  if (operator) add('search-operator', 3, 'search operator syntax')
  else if (n <= 3) add('short-query', -2, `${n} words`)
  else if (n <= 5) add('short-query', -1, `${n} words`)
  if (n >= 4 && IMPERATIVE.test(lower))
    add('imperative-start', 2, `starts with "${words[0]}"`)
  if (PROMPT_GRAMMAR.test(lower)) add('prompt-grammar', 1.5, 'prompt phrasing')
  if (SECOND_PERSON.test(lower))
    add('second-person', 1.5, 'addresses an assistant')
  const commas = lower.match(/,/g)?.length ?? 0
  const separators =
    commas +
    // "a, b and c": the closing "and" of a comma list is a separator too.
    (commas ? (lower.match(/\sand\s/g)?.length ?? 0) : 0) +
    (lower.match(/\s(vs\.?|versus|or)\s/g)?.length ?? 0) +
    (lower.match(/\S\/\S/g)?.length ?? 0)
  if (separators >= 2) add('enumeration', 1.5, `${separators} separators`)
  const withoutOperators = lower.replace(/(^|\s)[a-z]+:\S+/g, ' ')
  if (/[:;()[\]{}]/.test(withoutOperators))
    add('structured-punctuation', 1, 'colon, semicolon or brackets')
  if (n >= 6 && /\b20\d\d\b/.test(lower))
    add('year-qualifier', 1, 'year in a long query')
  if (
    (QUESTION_START.test(lower) && n >= 12) ||
    (lower.endsWith('?') && n >= 8)
  )
    add('long-question', 1, 'long natural-language question')
  if (/\b(near me|open now)\b/.test(lower))
    add('local-intent', -1, 'local intent')

  const clicks = metrics.clicks ?? 0
  const impressions = metrics.impressions ?? 0
  if (metrics.clicks !== undefined) {
    if (impressions >= 10 && clicks / impressions >= 0.05)
      add(
        'has-clicks',
        -2,
        `CTR ${Math.round((clicks / impressions) * 1000) / 10}%`,
      )
    else if (clicks > 0) add('has-clicks', -1, `${clicks} clicks`)
    else if (impressions >= 20 && n >= 6)
      add('zero-click-long', 1, `${impressions} impressions, 0 clicks`)
  }

  const score =
    Math.round(signals.reduce((s, x) => s + x.weight, 0) * 100) / 100
  const audience: Audience =
    score >= agentThreshold
      ? 'agent'
      : score <= humanThreshold
        ? 'human'
        : 'uncertain'
  return { audience, score, signals }
}
