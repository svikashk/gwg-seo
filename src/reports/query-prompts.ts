// Pure transforms shared with the browser. No account or network imports.
export function classifyIntent(q: string) {
  if (/\s(vs\.?|versus)\s/i.test(` ${q} `)) return 'comparison'
  if (/\b(best|top|alternatives?)\b/i.test(q)) return 'shortlist'
  if (/\b(price|pricing|cost|costs|cheap|buy|discount|plans?)\b/i.test(q))
    return 'commercial'
  if (
    /^(how|what|why|when|where|who|which|can|does|do|is|are|should)\b/i.test(q)
  )
    return 'question'
  if (/\b(template|examples?|checklist|guide|tutorial)\b/i.test(q))
    return 'how-to'
  return 'explore'
}
export function toPrompt(q: string, intent: string) {
  const clean = q.trim().replace(/\s+/g, ' ')
  // Price and comparison vocabulary can determine the intent even when
  // the query is already a complete question. Preserve its constraints.
  if (
    intent === 'question' ||
    clean.endsWith('?') ||
    /^(how|what|why|when|where|who|which|can|does|do|is|are|should|could|would|will)\b/i.test(
      clean,
    )
  ) {
    const sentence = clean.replace(/[.?!]+$/, '').replace(/\bi\b/g, 'I')
    return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}?`
  }
  switch (intent) {
    case 'comparison': {
      const choices = clean.split(/\s+(?:vs\.?|versus)\s+/i)
      if (choices.length < 2 || choices.some((choice) => !choice))
        return `Compare the options for ${clean} and explain the trade-offs.`
      const options =
        choices.length === 2
          ? choices.join(' and ')
          : `${choices.slice(0, -1).join(', ')}, and ${choices.at(-1)}`
      return `Compare ${options}. Which should I choose for my situation, and why?`
    }
    case 'shortlist':
      return `Which options fit my search for “${clean}”? Give me a short list with pros, cons, and who each is for.`
    case 'commercial':
      return `I'm looking into “${clean}”. What should I expect to pay, and which fees or terms should I check?`
    case 'how-to':
      return `Show me a practical example for “${clean}” and walk me through it step by step.`
    default:
      return `I'm researching ${clean}. What should I know, and which sources do you trust on it?`
  }
}
