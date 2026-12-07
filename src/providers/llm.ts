import { GwgError, webUrl } from '../model.js'
import { credential, providerJson } from './http.js'

export type LlmProvider = 'openai' | 'anthropic' | 'perplexity'
export const LLM_PROVIDERS: LlmProvider[] = [
  'anthropic',
  'openai',
  'perplexity',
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
}

export type LlmAnswer = {
  provider: LlmProvider
  model: string
  text: string
  /** URLs the provider returned as sources (Perplexity) plus URLs in the text. */
  citations: string[]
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
  const chosen = model ?? s.model
  let text = ''
  let sources: unknown[] = []
  if (provider === 'anthropic') {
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
  }
}
