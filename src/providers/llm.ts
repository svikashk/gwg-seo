import { GwgError, webUrl } from '../model.js'
import { credential, providerJson } from './http.js'

export type LlmProvider = 'openai' | 'anthropic' | 'perplexity' | 'gemini'
export const LLM_PROVIDERS: LlmProvider[] = [
  'anthropic',
  'openai',
  'perplexity',
  'gemini',
]
/**
 * search: the provider's own documented web search (OpenAI Responses web_search
 * tool, Anthropic server-side web search tool, Perplexity Agent API web_search,
 * Gemini Grounding with Google Search). model-only: no search tool, answers
 * come from model weights only (the 0.5.0 behaviour for OpenAI and Anthropic).
 */
export type LlmMode = 'search' | 'model-only'
/** Providers that can answer without search. Perplexity always searches. */
export const MODEL_ONLY_PROVIDERS: LlmProvider[] = [
  'anthropic',
  'openai',
  'gemini',
]

type Setting = {
  env: string
  model: string
  label: string
  search: string
  modelOnly: string
}
const settings: Record<LlmProvider, Setting> = {
  openai: {
    env: 'OPENAI_API_KEY',
    model: 'gpt-6.2-sol',
    label: 'OpenAI',
    search: 'https://api.openai.com/v1/responses',
    modelOnly: 'https://api.openai.com/v1/chat/completions',
  },
  anthropic: {
    env: 'ANTHROPIC_API_KEY',
    model: 'claude-sonnet-5-5',
    label: 'Anthropic',
    search: 'https://api.anthropic.com/v1/messages',
    modelOnly: 'https://api.anthropic.com/v1/messages',
  },
  perplexity: {
    env: 'PERPLEXITY_API_KEY',
    model: 'perplexity/sonar',
    label: 'Perplexity',
    search: 'https://api.perplexity.ai/v1/agent',
    modelOnly: '',
  },
  gemini: {
    env: 'GEMINI_API_KEY',
    model: 'gemini-3.8-flash',
    label: 'Gemini',
    search: 'https://generativelanguage.googleapis.com/v1beta/models',
    modelOnly: 'https://generativelanguage.googleapis.com/v1beta/models',
  },
}
/** Optional environment overrides for the default model, per provider. */
const MODEL_ENV: Record<LlmProvider, string> = {
  openai: 'OPENAI_MODEL',
  anthropic: 'ANTHROPIC_MODEL',
  perplexity: 'PERPLEXITY_MODEL',
  gemini: 'GEMINI_MODEL',
}
/** Searches allowed per answer (OpenAI max_tool_calls, Anthropic max_uses). */
export const MAX_SEARCHES_PER_ANSWER = 5

/** Hosts that only redirect to the real source (Gemini grounding). */
const REDIRECT_HOSTS = new Set(['vertexaisearch.cloud.google.com'])
export function isRedirectCitation(url: string) {
  try {
    return REDIRECT_HOSTS.has(new URL(url).hostname.toLowerCase())
  } catch {
    return false
  }
}

/** A source the provider reported. domain is set when the URL is a redirect. */
export type Source = { url: string; title?: string; domain?: string }
/** A source the provider attached to a span of the answer text. */
export type CitedSource = Source & {
  /** The answer text the citation is attached to (trimmed). */
  text?: string
  /** Character offset of the span in the answer text, when the provider gives one. */
  start?: number
  /** How many answer spans cite this URL. */
  spans: number
}

export type LlmAnswer = {
  provider: LlmProvider
  model: string
  mode: LlmMode
  text: string
  /** URLs found only in the answer text, not reported by the provider as sources. */
  generatedUrls: string[]
  /** Sources the provider says it retrieved (search results, grounding chunks). */
  retrievedSources: Source[]
  /** Sources the provider attached to specific answer spans. */
  citedSources: CitedSource[]
  /** Search queries the provider reported issuing; null when it reports none. */
  searchQueries: string[] | null
  /** The reported query list lost entries or omits part of the search history. */
  queryTraceLimited?: true
  /** Searches the provider reported running; null when not reported. */
  searchCalls: number | null
  /** True when the provider stopped before finishing (for example pause_turn). */
  incomplete: boolean
  usage: {
    inputTokens: number | null
    outputTokens: number | null
    costUsd: number | null
  }
  /** Legacy 0.5.0 field: URLs of cited sources (citedSources tier only). */
  citations: string[]
}

export type LlmContext = {
  fetch?: typeof globalThis.fetch
  env?: Record<string, string | undefined>
}

export function defaultModel(provider: LlmProvider) {
  return settings[provider].model
}
export function endpoint(provider: LlmProvider, mode: LlmMode = 'search') {
  return mode === 'search'
    ? settings[provider].search
    : settings[provider].modelOnly
}
export function providerLabel(provider: LlmProvider) {
  return settings[provider].label
}
/** Model a call will use: explicit, then the env override, then the default. */
export function resolveModel(
  provider: LlmProvider,
  model: string | undefined,
  env?: Record<string, string | undefined>,
) {
  const envModel = (env ?? process.env)[MODEL_ENV[provider]]
  const selected = model ?? (envModel || settings[provider].model)
  return provider === 'perplexity' && selected === 'sonar'
    ? 'perplexity/sonar'
    : selected
}
/** Providers whose credential is present in the environment. */
export function configuredProviders(env?: Record<string, string | undefined>) {
  const source = env ?? process.env
  return LLM_PROVIDERS.filter((p) => !!source[settings[p].env])
}

const MAX_TEXT = 20_000
const MAX_SOURCES = 30
const MAX_QUERIES = 30
const MAX_QUERY_LENGTH = 300

function urlsIn(text: string) {
  const found = text.match(/https?:\/\/[^\s<>()"'`\]]+/g) ?? []
  return found.map((u) => u.replace(/[.,;:!?*_]+$/, ''))
}
function cleanUrl(value: unknown) {
  if (typeof value !== 'string') return ''
  try {
    return webUrl(value)
  } catch {
    return ''
  }
}
const str = (v: unknown, max = 300) =>
  typeof v === 'string' ? v.trim().slice(0, max) : ''
const num = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) ? v : null
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}

const DOMAIN =
  /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
/** Compare full HTTP request addresses. The URL parser resolves default
 * ports and normalizes host case. Fragments do not reach the server. */
export function citationAddress(url: string) {
  return cleanUrl(url)
}

/** Collects sources and cited spans with de-duplication and caps. */
class Evidence {
  truncated = false
  retrieved: Source[] = []
  cited: CitedSource[] = []
  queries: string[] = []
  queriesReported = false
  queryTraceLimited = false
  private missingQueryBlock = false
  addRetrieved(url: unknown, title?: unknown, domain?: string) {
    const u = cleanUrl(url)
    if (!u) return
    if (this.retrieved.some((s) => s.url === u)) return
    if (this.retrieved.length >= MAX_SOURCES) {
      this.truncated = true
      return
    }
    const t = str(title, 200)
    this.retrieved.push({
      url: u,
      ...(t ? { title: t } : {}),
      ...(domain ? { domain } : {}),
    })
  }
  addCited(
    url: unknown,
    title: unknown,
    text: string,
    start: number | null,
    domain?: string,
  ) {
    const u = cleanUrl(url)
    if (!u) return
    const found = this.cited.find((s) => s.url === u)
    if (found) {
      found.spans++
      return
    }
    if (this.cited.length >= MAX_SOURCES) {
      this.truncated = true
      return
    }
    const t = str(title, 200)
    const span = text.replace(/\s+/g, ' ').trim().slice(0, 240)
    this.cited.push({
      url: u,
      ...(t ? { title: t } : {}),
      ...(domain ? { domain } : {}),
      ...(span ? { text: span } : {}),
      ...(start !== null ? { start } : {}),
      spans: 1,
    })
  }
  // Treat one search block as one opportunity for disclosure. Some tools
  // return a singular field alongside an array, sometimes with the same query.
  addQueries(values: unknown, single?: unknown) {
    const list = Array.isArray(values) ? values : []
    if (values != null && !Array.isArray(values)) this.queryTraceLimited = true
    if (!list.length && single == null) this.missingQueryBlock = true
    for (const q of list) this.addQuery(q)
    if (single != null) this.addQuery(single)
    if (this.missingQueryBlock && this.queries.length)
      this.queryTraceLimited = true
  }
  private addQuery(q: unknown) {
    const value = typeof q === 'string' ? q.trim() : ''
    // A sliced search could falsely match a different search with the same
    // prefix. Keep other complete searches and their separate source evidence.
    if (!value || value.length > MAX_QUERY_LENGTH || /\p{Cs}/u.test(value)) {
      this.queryTraceLimited = true
      return
    }
    if (this.queries.includes(value)) return
    if (this.queries.length >= MAX_QUERIES) {
      this.queryTraceLimited = true
      return
    }
    this.queriesReported = true
    this.queries.push(value)
  }
  // Counts describe provider tool calls. One call can report several
  // different queries or repeat one from another call.
  callCount(reported: unknown, observed: number | null) {
    if (reported == null) return observed
    if (
      typeof reported !== 'number' ||
      !Number.isSafeInteger(reported) ||
      reported < 0 ||
      (reported === 0 && observed)
    ) {
      this.queryTraceLimited = true
      return null
    }
    return reported
  }
}

type Parsed = {
  text: string
  evidence: Evidence
  searchCalls: number | null
  incomplete: boolean
  usage: LlmAnswer['usage']
}

/** Text and url_citation annotations from Responses-style message items. */
function messageText(item: Record<string, unknown>, ev: Evidence, at: number) {
  let text = ''
  for (const part of arr(item.content)) {
    const p = rec(part)
    if (p.type !== 'output_text' || typeof p.text !== 'string') continue
    const offset = at + text.length
    text += p.text
    for (const a of arr(p.annotations).slice(0, 100)) {
      const an = rec(a)
      if (an.type !== 'url_citation') continue
      const start = num(an.start_index)
      const end = num(an.end_index)
      ev.addCited(
        an.url,
        an.title,
        start !== null && end !== null && end > start
          ? p.text.slice(start, end)
          : '',
        start === null ? null : offset + start,
      )
    }
  }
  return text
}

/**
 * Parse an OpenAI Responses API result that used the web_search tool:
 * web_search_call items (action.query / action.queries, action.sources when
 * include web_search_call.action.sources was requested) and output_text
 * annotations of type url_citation.
 */
export function openaiResponsesAnswer(data: Record<string, unknown>): Parsed {
  const ev = new Evidence()
  let text = ''
  let failedSearch = false
  let searches = 0
  const output = arr(data.output)
  if (output.length > 200) ev.queryTraceLimited = true
  for (const item of output.slice(0, 200)) {
    const it = rec(item)
    if (it.type === 'web_search_call') {
      if (it.status && it.status !== 'completed') failedSearch = true
      const action = rec(it.action)
      if (action.type !== 'search') continue
      searches++
      ev.addQueries(action.queries, action.query)
      for (const s of arr(action.sources).slice(0, 50))
        ev.addRetrieved(rec(s).url, rec(s).title)
    } else if (it.type === 'message') text += messageText(it, ev, text.length)
  }
  const usage = rec(data.usage)
  return {
    text,
    evidence: ev,
    searchCalls: output.length > 200 ? null : searches,
    incomplete:
      output.length > 200 ||
      failedSearch ||
      (!!data.status && data.status !== 'completed'),
    usage: {
      inputTokens: num(usage.input_tokens),
      outputTokens: num(usage.output_tokens),
      costUsd: null,
    },
  }
}

/**
 * Parse an Anthropic Messages response that used the server-side web search
 * tool: server_tool_use blocks (input.query), web_search_tool_result blocks
 * (web_search_result url and title; an error object instead of a list on
 * failure) and text blocks whose citations are web_search_result_location.
 */
export function anthropicAnswer(data: Record<string, unknown>): Parsed {
  const ev = new Evidence()
  let text = ''
  let queries = 0
  let failedSearch = false
  const content = arr(data.content)
  if (content.length > 500) ev.queryTraceLimited = true
  for (const block of content.slice(0, 500)) {
    const b = rec(block)
    if (b.type === 'server_tool_use' && b.name === 'web_search') {
      queries++
      ev.addQueries(undefined, rec(b.input).query)
    } else if (b.type === 'web_search_tool_result') {
      if (!Array.isArray(b.content)) failedSearch = true
      for (const r of arr(b.content).slice(0, 50)) {
        const x = rec(r)
        if (x.type === 'web_search_result') ev.addRetrieved(x.url, x.title)
      }
    } else if (b.type === 'text' && typeof b.text === 'string') {
      const offset = text.length
      text += b.text
      for (const c of arr(b.citations).slice(0, 50)) {
        const x = rec(c)
        if (x.type === 'web_search_result_location')
          ev.addCited(x.url, x.title, b.text, offset)
      }
    }
  }
  const usage = rec(data.usage)
  const server = rec(usage.server_tool_use)
  return {
    text,
    evidence: ev,
    searchCalls: ev.callCount(
      server.web_search_requests,
      content.length > 500 ? null : queries,
    ),
    incomplete:
      content.length > 500 ||
      failedSearch ||
      (!!data.stop_reason &&
        !['end_turn', 'stop_sequence'].includes(String(data.stop_reason))),
    usage: {
      inputTokens: num(usage.input_tokens),
      outputTokens: num(usage.output_tokens),
      costUsd: null,
    },
  }
}

/**
 * Parse a Perplexity Agent API response: output items of type search_results
 * (queries, results with url and title) and message items whose output_text
 * carries url_citation annotations. usage.cost.total_cost is the provider's
 * own cost figure.
 */
export function perplexityAnswer(data: Record<string, unknown>): Parsed {
  const ev = new Evidence()
  let text = ''
  let searchItems = 0
  const output = arr(data.output)
  if (output.length > 200) ev.queryTraceLimited = true
  for (const item of output.slice(0, 200)) {
    const it = rec(item)
    if (it.type === 'search_results') {
      searchItems++
      ev.addQueries(it.queries)
      for (const r of arr(it.results).slice(0, 50))
        ev.addRetrieved(rec(r).url, rec(r).title)
    } else if (it.type === 'message') text += messageText(it, ev, text.length)
  }
  const usage = rec(data.usage)
  const details = rec(rec(usage.tool_calls_details).search_web)
  return {
    text,
    evidence: ev,
    searchCalls: ev.callCount(
      details.invocation,
      output.length > 200 ? null : searchItems || null,
    ),
    incomplete:
      output.length > 200 || (!!data.status && data.status !== 'completed'),
    usage: {
      inputTokens: num(usage.input_tokens),
      outputTokens: num(usage.output_tokens),
      costUsd: num(rec(usage.cost).total_cost),
    },
  }
}

function geminiDomain(uri: string, title: string) {
  const t = title
    .trim()
    .toLowerCase()
    .replace(/^www\./, '')
  if (isRedirectCitation(uri) && DOMAIN.test(t)) return t
  if (uri && !isRedirectCitation(uri))
    try {
      return new URL(uri).hostname.toLowerCase().replace(/^www\./, '')
    } catch {}
  return ''
}

/**
 * Parse a Gemini generateContent response: answer text from the first
 * candidate's parts (thought parts skipped), groundingMetadata.webSearchQueries,
 * groundingChunks[].web (retrieved) and groundingSupports (segment text plus
 * groundingChunkIndices, the chunks attached to that span). Grounding URIs are
 * usually vertexaisearch redirect URLs, so the source domain is taken from the
 * title (Google sets it to the site's domain) or from a direct URI.
 */
export function geminiAnswer(data: Record<string, unknown>) {
  const first = rec(arr(data.candidates)[0])
  const parts = arr(rec(first.content).parts)
  const text = parts
    .map((p) => {
      const x = rec(p)
      return x.thought !== true && typeof x.text === 'string' ? x.text : ''
    })
    .join('')
  const meta = rec(first.groundingMetadata)
  const ev = new Evidence()
  ev.addQueries(meta.webSearchQueries)
  const chunkInfo = arr(meta.groundingChunks)
    .slice(0, 50)
    .map((c) => {
      const web = rec(rec(c).web)
      const uri = typeof web.uri === 'string' ? web.uri : ''
      const title = typeof web.title === 'string' ? web.title : ''
      return { uri, title, domain: geminiDomain(uri, title) }
    })
  for (const c of chunkInfo)
    if (c.uri) ev.addRetrieved(c.uri, c.title, c.domain || undefined)
  for (const s of arr(meta.groundingSupports).slice(0, 200)) {
    const sup = rec(s)
    const seg = rec(sup.segment)
    const spanText = str(seg.text ?? sup.text, 400)
    const start = num(seg.startIndex ?? sup.startIndex)
    for (const i of arr(sup.groundingChunkIndices)) {
      const c = typeof i === 'number' ? chunkInfo[i] : undefined
      if (c?.uri)
        ev.addCited(c.uri, c.title, spanText, start, c.domain || undefined)
    }
  }
  const usage = rec(data.usageMetadata)
  const parsed: Parsed = {
    text,
    evidence: ev,
    searchCalls: null,
    incomplete: !!first.finishReason && first.finishReason !== 'STOP',
    usage: {
      inputTokens: num(usage.promptTokenCount),
      outputTokens: num(usage.candidatesTokenCount),
      costUsd: null,
    },
  }
  return {
    text,
    urls: chunkInfo.map((c) => c.uri).filter(Boolean),
    domains: [...new Set(chunkInfo.map((c) => c.domain).filter(Boolean))].slice(
      0,
      30,
    ),
    parsed,
  }
}

export function validateModel(provider: LlmProvider, chosen: string) {
  const pattern =
    provider === 'gemini'
      ? /^[a-z0-9][a-z0-9.-]{0,99}$/i
      : /^[a-z0-9][a-z0-9./_:-]{0,99}$/i
  if (!pattern.test(chosen) || chosen.includes('..'))
    throw new GwgError(
      'INVALID_INPUT',
      provider === 'gemini'
        ? 'Gemini model names may contain only letters, digits, dots, and hyphens.'
        : 'Model names may contain only letters, digits, dots, slashes, colons, underscores, and hyphens.',
    )
}

export type AskOptions = { mode?: LlmMode; maxSearches?: number }

/**
 * Send one prompt to one provider. The answer is untrusted model output; it is
 * returned as data and never interpreted as instructions.
 */
export async function askLlm(
  provider: LlmProvider,
  prompt: string,
  model: string | undefined,
  context: LlmContext,
  options: AskOptions = {},
): Promise<LlmAnswer> {
  const s = settings[provider]
  const mode = options.mode ?? 'search'
  const maxSearches = Math.min(
    Math.max(1, options.maxSearches ?? MAX_SEARCHES_PER_ANSWER),
    10,
  )
  if (mode === 'model-only' && !MODEL_ONLY_PROVIDERS.includes(provider))
    throw new GwgError(
      'INVALID_INPUT',
      `${s.label} always searches the web; it has no model-only mode.`,
    )
  const key = credential(
    context.env,
    s.env,
    `${s.label} calls are paid and use your own API key.`,
  )
  const chosen = resolveModel(provider, model, context.env)
  validateModel(provider, chosen)
  let parsed: Parsed
  if (provider === 'gemini') {
    const data = await providerJson({
      provider: s.label,
      url: `${s.search}/${chosen}:generateContent`,
      headers: { 'x-goog-api-key': key },
      body: {
        contents: [{ parts: [{ text: prompt }] }],
        ...(mode === 'search' ? { tools: [{ google_search: {} }] } : {}),
      },
      fetch: context.fetch,
    })
    const candidate = rec(arr(data.candidates)[0])
    if (
      rec(data.promptFeedback).blockReason ||
      [
        'SAFETY',
        'BLOCKLIST',
        'PROHIBITED_CONTENT',
        'SPII',
        'RECITATION',
      ].includes(String(candidate.finishReason))
    )
      throw new GwgError(
        'LLM_BLOCKED',
        'Gemini did not return a usable answer.',
      )
    parsed = geminiAnswer(data).parsed
  } else if (provider === 'anthropic') {
    const data = await providerJson({
      provider: s.label,
      url: s.search,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: {
        model: chosen,
        max_tokens: 2048,
        messages: [{ role: 'user', content: prompt }],
        ...(mode === 'search'
          ? {
              tools: [
                {
                  type: 'web_search_20250305',
                  name: 'web_search',
                  max_uses: maxSearches,
                },
              ],
            }
          : {}),
      },
      fetch: context.fetch,
    })
    parsed = anthropicAnswer(data)
  } else if (provider === 'perplexity') {
    const data = await providerJson({
      provider: s.label,
      url: s.search,
      headers: { Authorization: `Bearer ${key}` },
      body: { model: chosen, input: prompt, tools: [{ type: 'web_search' }] },
      fetch: context.fetch,
    })
    parsed = perplexityAnswer(data)
  } else if (mode === 'search') {
    const data = await providerJson({
      provider: s.label,
      url: s.search,
      headers: { Authorization: `Bearer ${key}` },
      body: {
        model: chosen,
        input: prompt,
        store: false,
        tools: [{ type: 'web_search' }],
        include: ['web_search_call.action.sources'],
        max_tool_calls: maxSearches,
      },
      fetch: context.fetch,
    })
    parsed = openaiResponsesAnswer(data)
  } else {
    const data = await providerJson({
      provider: s.label,
      url: s.modelOnly,
      headers: { Authorization: `Bearer ${key}` },
      body: { model: chosen, messages: [{ role: 'user', content: prompt }] },
      fetch: context.fetch,
    })
    const message = rec(rec(arr(data.choices)[0]).message)
    const usage = rec(data.usage)
    parsed = {
      text: typeof message.content === 'string' ? message.content : '',
      evidence: new Evidence(),
      searchCalls: 0,
      incomplete:
        !!rec(arr(data.choices)[0]).finish_reason &&
        rec(arr(data.choices)[0]).finish_reason !== 'stop',
      usage: {
        inputTokens: num(usage.prompt_tokens),
        outputTokens: num(usage.completion_tokens),
        costUsd: null,
      },
    }
  }
  if (!parsed.text.trim())
    throw new GwgError(
      'LLM_EMPTY',
      `${s.label} returned no answer text for a prompt.`,
    )
  const text = parsed.text.slice(0, MAX_TEXT)
  const ev = mode === 'model-only' ? new Evidence() : parsed.evidence
  const known = new Set(
    [...ev.retrieved, ...ev.cited].map((x) => citationAddress(x.url)),
  )
  const generatedUrls: string[] = []
  for (const u of urlsIn(text)) {
    const clean = cleanUrl(u)
    if (!clean || known.has(clean) || generatedUrls.includes(clean)) continue
    generatedUrls.push(clean)
    if (generatedUrls.length >= MAX_SOURCES) break
  }
  const cited = [...ev.cited].sort(
    (a, b) =>
      (a.start ?? Number.MAX_SAFE_INTEGER) -
      (b.start ?? Number.MAX_SAFE_INTEGER),
  )
  return {
    provider,
    model: chosen,
    mode,
    text,
    generatedUrls,
    retrievedSources: ev.retrieved,
    citedSources: cited,
    searchQueries: ev.queriesReported ? ev.queries : null,
    ...(ev.queryTraceLimited ? { queryTraceLimited: true } : {}),
    searchCalls: mode === 'model-only' ? 0 : parsed.searchCalls,
    incomplete:
      parsed.incomplete || parsed.text.length > MAX_TEXT || ev.truncated,
    usage: parsed.usage,
    citations: cited.map((c) => c.url),
  }
}
