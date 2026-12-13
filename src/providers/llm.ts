import { GwgError, webUrl } from '../model.js'
import { credential, providerJson } from './http.js'

export type LlmProvider = 'openai' | 'anthropic' | 'perplexity' | 'gemini'
export const LLM_PROVIDERS: LlmProvider[] = [
  'anthropic',
  'openai',
  'perplexity',
  'gemini',
]

const settings: Record<
  LlmProvider,
  { env: string; model: string; label: string; endpoint: string }
> = {
  openai: {
    env: 'OPENAI_API_KEY',
    model: 'gpt-4.1-mini',
    label: 'OpenAI',
    endpoint: 'https://api.openai.com/v1/chat/completions',
  },
  anthropic: {
    env: 'ANTHROPIC_API_KEY',
    model: 'claude-sonnet-5-5',
    label: 'Anthropic',
    endpoint: 'https://api.anthropic.com/v1/messages',
  },
  perplexity: {
    env: 'PERPLEXITY_API_KEY',
    model: 'sonar',
    label: 'Perplexity',
    endpoint: 'https://api.perplexity.ai/chat/completions',
  },
  gemini: {
    env: 'GEMINI_API_KEY',
    model: 'gemini-2.5-flash',
    label: 'Gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
  },
}
/** Optional environment overrides for the default model, per provider. */
const MODEL_ENV: Partial<Record<LlmProvider, string>> = {
  gemini: 'GEMINI_MODEL',
}
/** Hosts that only redirect to the real source (Gemini grounding). */
const REDIRECT_HOSTS = new Set(['vertexaisearch.cloud.google.com'])
export function isRedirectCitation(url: string) {
  try {
    return REDIRECT_HOSTS.has(new URL(url).hostname.toLowerCase())
  } catch {
    return false
  }
}

export type LlmAnswer = {
  provider: LlmProvider
  model: string
  text: string
  /** URLs the provider returned as sources (Perplexity, Gemini) plus URLs in the text. */
  citations: string[]
  /**
   * Domains of cited sources when the provider returns redirect URLs instead of
   * the source URL (Gemini grounding gives the domain as the source title).
   */
  sourceDomains?: string[]
}

export type LlmContext = {
  fetch?: typeof globalThis.fetch
  env?: Record<string, string | undefined>
}

export function defaultModel(provider: LlmProvider) {
  return settings[provider].model
}
export function endpoint(provider: LlmProvider) {
  return settings[provider].endpoint
}
/** Providers whose credential is present in the environment. */
export function configuredProviders(env?: Record<string, string | undefined>) {
  const source = env ?? process.env
  return LLM_PROVIDERS.filter((p) => !!source[settings[p].env])
}

const MAX_TEXT = 20_000

function urlsIn(text: string) {
  const found = text.match(/https?:\/\/[^\s<>()"'`\]]+/g) ?? []
  return found.map((u) => u.replace(/[.,;:!?]+$/, ''))
}
function cleanUrls(values: unknown[]) {
  const out: string[] = []
  for (const v of values) {
    if (typeof v !== 'string') continue
    try {
      const u = webUrl(v)
      if (!out.includes(u)) out.push(u)
    } catch {}
    if (out.length >= 30) break
  }
  return out
}

/**
 * Send one prompt to one provider. The answer is untrusted model output; it is
 * returned as data and never interpreted as instructions.
 */
export async function askLlm(
  provider: LlmProvider,
  prompt: string,
  model: string | undefined,
  context: LlmContext,
): Promise<LlmAnswer> {
  const s = settings[provider]
  const key = credential(
    context.env,
    s.env,
    `${s.label} calls are paid and use your own API key.`,
  )
  const envName = MODEL_ENV[provider]
  const envModel = envName ? (context.env ?? process.env)[envName] : undefined
  const chosen = model ?? (envModel || s.model)
  let text = ''
  let sources: unknown[] = []
  let sourceDomains: string[] | undefined
  if (provider === 'gemini') {
    if (!/^[a-z0-9][a-z0-9.-]{0,99}$/i.test(chosen))
      throw new GwgError(
        'INVALID_INPUT',
        'Gemini model names may contain only letters, digits, dots, and hyphens.',
      )
    const data = await providerJson({
      provider: s.label,
      url: `${s.endpoint}/${chosen}:generateContent`,
      headers: { 'x-goog-api-key': key },
      body: {
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
      },
      fetch: context.fetch,
    })
    const parsed = geminiAnswer(data)
    text = parsed.text
    sources = parsed.urls
    sourceDomains = parsed.domains
  } else if (provider === 'anthropic') {
    const data = await providerJson({
      provider: s.label,
      url: s.endpoint,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: {
        model: chosen,
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }],
      },
      fetch: context.fetch,
    })
    const blocks = Array.isArray(data.content) ? data.content : []
    text = blocks
      .map((b) =>
        b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'
          ? String((b as { text?: unknown }).text ?? '')
          : '',
      )
      .join('\n')
  } else {
    const data = await providerJson({
      provider: s.label,
      url: s.endpoint,
      headers: { Authorization: `Bearer ${key}` },
      body: {
        model: chosen,
        messages: [{ role: 'user', content: prompt }],
      },
      fetch: context.fetch,
    })
    const choices = Array.isArray(data.choices) ? data.choices : []
    const message = (choices[0] as { message?: { content?: unknown } })?.message
    text = typeof message?.content === 'string' ? message.content : ''
    if (Array.isArray(data.citations)) sources = [...data.citations]
    if (Array.isArray(data.search_results))
      for (const r of data.search_results)
        if (r && typeof r === 'object')
          sources.push((r as { url?: unknown }).url)
  }
  if (!text)
    throw new GwgError(
      'LLM_EMPTY',
      `${s.label} returned no answer text for a prompt.`,
    )
  text = text.slice(0, MAX_TEXT)
  return {
    provider,
    model: chosen,
    text,
    citations: cleanUrls([...sources, ...urlsIn(text)]),
    ...(sourceDomains ? { sourceDomains } : {}),
  }
}

const DOMAIN =
  /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/**
 * Parse a Gemini generateContent response: answer text from the first
 * candidate's parts (thought parts skipped) and grounding sources from
 * groundingMetadata.groundingChunks[].web. Grounding URIs are usually
 * vertexaisearch redirect URLs, so the source domain is taken from the title
 * (Google sets it to the site's domain) or, failing that, from a direct URI.
 */
export function geminiAnswer(data: Record<string, unknown>) {
  const candidates = Array.isArray(data.candidates) ? data.candidates : []
  const first = (candidates[0] ?? {}) as {
    content?: { parts?: unknown }
    groundingMetadata?: { groundingChunks?: unknown }
  }
  const parts = Array.isArray(first.content?.parts) ? first.content.parts : []
  const text = parts
    .map((p) =>
      p &&
      typeof p === 'object' &&
      (p as { thought?: unknown }).thought !== true &&
      typeof (p as { text?: unknown }).text === 'string'
        ? (p as { text: string }).text
        : '',
    )
    .join('')
  const chunks = Array.isArray(first.groundingMetadata?.groundingChunks)
    ? first.groundingMetadata.groundingChunks
    : []
  const urls: string[] = []
  const domains: string[] = []
  for (const c of chunks.slice(0, 50)) {
    const web = (c as { web?: { uri?: unknown; title?: unknown } })?.web
    if (!web || typeof web !== 'object') continue
    const uri = typeof web.uri === 'string' ? web.uri : ''
    const title =
      typeof web.title === 'string'
        ? web.title
            .trim()
            .toLowerCase()
            .replace(/^www\./, '')
        : ''
    if (uri) urls.push(uri)
    let domain = DOMAIN.test(title) ? title : ''
    if (!domain && uri && !isRedirectCitation(uri))
      try {
        domain = new URL(uri).hostname.toLowerCase().replace(/^www\./, '')
      } catch {}
    if (domain && !domains.includes(domain)) domains.push(domain)
  }
  return { text, urls, domains: domains.slice(0, 30) }
}
