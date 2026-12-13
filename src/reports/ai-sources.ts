/** Referrer hosts of AI assistants, shared by GA4 and CRM attribution reports. */
export const AI_SOURCES: [string, RegExp][] = [
  ['ChatGPT', /(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com)$/i],
  ['Perplexity', /(^|\.)perplexity\.ai$/i],
  ['Claude', /(^|\.)claude\.ai$/i],
  ['Gemini', /(^|\.)(gemini\.google\.com|bard\.google\.com)$/i],
  [
    'Microsoft Copilot',
    /(^|\.)(copilot\.microsoft\.com|copilot\.cloud\.microsoft)$/i,
  ],
  ['DeepSeek', /(^|\.)deepseek\.com$/i],
  ['Meta AI', /(^|\.)meta\.ai$/i],
  ['You.com', /(^|\.)you\.com$/i],
  ['Phind', /(^|\.)phind\.com$/i],
  ['Grok', /(^|\.)grok\.com$/i],
  ['Mistral Le Chat', /(^|\.)chat\.mistral\.ai$/i],
]

/** Assistant name for a referrer, source or URL, or undefined. */
export function assistant(source: string) {
  const host =
    source
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split('/')[0] ?? ''
  for (const [name, re] of AI_SOURCES) if (re.test(host)) return name
  return undefined
}
