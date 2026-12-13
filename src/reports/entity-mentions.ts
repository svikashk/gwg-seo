// Shared by the local reports and the paste-in browser tracker. No I/O.
export const MENTION_RULE = 'entity-text-v2'
export function nameKey(value: string) {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase()
}
// JS word boundaries treat many letters as punctuation and fail on names
// ending in symbols (C++). Check the outside of the complete literal instead.
// Guard a dot between letters to avoid counting a domain suffix as a brand.
export function brandPattern(input: string) {
  const name = input.normalize('NFC').replace(/\s+/gu, ' ')
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const word = String.raw`[\p{L}\p{M}\p{N}\p{Pc}\p{Join_Control}]`
  const suffix = /[+#]$/.test(name) ? '(?![+#])' : ''
  return new RegExp(
    String.raw`(?<!${word})(?<!${word}\.)${literal}(?!${word})(?!\.${word})${suffix}`,
    'iu',
  )
}

type Entity = { name: string; domain: string }
type Host = { value: string; index: number; visible: boolean }

// Keep URLs out of the name search, including their paths, queries and
// fragments. Matching a supplied host is a separate route to a text mention.
// Scan bounded tokens instead of searching at every offset in a long label.
function scan(text: string) {
  const hosts: Host[] = []
  const normalized = text.normalize('NFC').replace(/\s+/gu, ' ')
  // Consume the whole destination before looking inside punctuation.
  // [Acme](https://publisher.example) has a visible label, whereas a URL
  // ending in /manual_(Acme) or ?item[Acme]=1 has no such label.
  const prose = normalized.replace(
    /(?<![\p{L}\p{M}\p{N}\p{Pc}.@%+-])(?:(?:[a-z]{2,24}:)?\/\/|[\p{L}\p{M}\p{N}._%+-]+@|(?:[\p{L}\p{N}-]{1,63}\.)+[\p{L}]{2,63}(?![\p{L}\p{N}_-])|\.{0,2}\/|[?#][^\s=]{1,128}=)[^\s<>|"“”`]*/giu,
    (token: string, index: number) => {
      const absolute = /^https?:\/\//i.test(token)
      const relative = token.startsWith('//')
      const address = token.replace(/^(?:https?:)?\/\//i, '')
      const raw = address.split(/[/?#]/, 1)[0] ?? ''
      if (raw.length > 300 || raw.includes('@')) return ' '.repeat(token.length)
      const authority = raw.replace(/[)\]}'’*,!;]+$/u, '')
      const hostname = authority.replace(/:\d*$/, '').replace(/\.$/, '')
      if (
        hostname.includes('.') &&
        hostname.length <= 253 &&
        !address.includes('\\') &&
        !hostname.includes('%')
      ) {
        try {
          const url = new URL(`https://${authority}`)
          const host = url.hostname
            .toLowerCase()
            .replace(/^www\./, '')
            .replace(/\.$/, '')
          if (
            !url.username &&
            !url.password &&
            /\.[a-z]{2,63}$/.test(host) &&
            host
              .split('.')
              .every((label) =>
                /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
              )
          )
            hosts.push({
              value: host,
              index,
              visible:
                absolute || relative || hostname === hostname.toLowerCase(),
            })
        } catch {
          // Credentials and malformed hosts provide no usable domain.
        }
      }
      return ' '.repeat(token.length)
    },
  )
  return { prose, hosts }
}

/** Visible host strings in supplied text, never provider citation evidence. */
export function textHosts(text: string) {
  return [
    ...new Set(
      scan(text)
        .hosts.filter((h) => h.visible)
        .map((h) => h.value),
    ),
  ]
}

function first({ prose, hosts }: ReturnType<typeof scan>, entity: Entity) {
  const name = nameKey(entity.name)
  const domain = entity.domain.toLowerCase().replace(/^www\./, '')
  const match = name ? brandPattern(name).exec(prose) : null
  const host = hosts.find(
    (h) =>
      h.value === name ||
      (domain && (h.value === domain || h.value.endsWith(`.${domain}`))),
  )
  const i = host
    ? match
      ? Math.min(match.index, host.index)
      : host.index
    : (match?.index ?? -1)
  const matchedBy: 'name' | 'domain' | 'both' | null = match
    ? host
      ? 'both'
      : 'name'
    : host
      ? 'domain'
      : null
  return { i, matchedBy }
}

/** Offset in the normalized text, sufficient for relative order only. */
export function mentionIndex(text: string, entity: Entity) {
  return first(scan(text), entity).i
}

export function mentionOrder<T extends Entity>(text: string, entities: T[]) {
  const content = scan(text)
  return entities
    .map((e) => ({ e, ...first(content, e) }))
    .filter((x) => x.i >= 0)
    .sort((a, b) => a.i - b.i)
}

// "Neutral" means only that this question has no literal match among the
// supplied entities. It says nothing about intent, aliases or model bias.
const scopes = ['neutral', 'brand', 'competitor', 'both'] as const
export type PromptScope = (typeof scopes)[number]
export function classifyPrompt(
  text: string,
  brand: Entity,
  competitors: Entity[],
) {
  const hits = mentionOrder(text, [brand, ...competitors])
  const own = hits.some((hit) => hit.e === brand)
  const other = hits.some((hit) => hit.e !== brand)
  const promptScope: PromptScope = own
    ? other
      ? 'both'
      : 'brand'
    : other
      ? 'competitor'
      : 'neutral'
  return { promptScope, namedEntities: hits.map((hit) => hit.e.name) }
}
export function labelPrompts(
  prompts: { text: string; generated: boolean }[],
  brand: Entity,
  competitors: Entity[],
) {
  return prompts.map(({ text, generated }) => ({
    text,
    generated,
    ...classifyPrompt(text, brand, competitors),
  }))
}

type AnswerVote = {
  prompt: string
  brand: { mentioned: boolean }
  competitors: Record<string, { mentioned: boolean }>
}
// Only pass eligible, unique attempts. Use the planned questions to retain
// empty schedules, even when an entire provider or question is missing.
export function promptGroups(
  prompts: string[],
  brand: Entity,
  competitors: Entity[],
  attemptsPerQuestion: number,
  eligibleAnswers: AnswerVote[],
) {
  const byScope = new Map(
    prompts.map((p) => [p, classifyPrompt(p, brand, competitors).promptScope]),
  )
  const rate = (n: number, d: number) =>
    d ? Math.round((1000 * n) / d) / 1000 : null
  return scopes.map((promptScope) => {
    const questions = [...byScope.values()].filter(
      (s) => s === promptScope,
    ).length
    const planned = questions * attemptsPerQuestion
    const rows = eligibleAnswers.filter(
      (a) => byScope.get(a.prompt) === promptScope,
    )
    const eligible = rows.length
    const complete = planned > 0 && eligible === planned
    const counts = [brand, ...competitors].map((e) => ({
      name: e.name,
      mentions: rows.filter(
        (a) =>
          (e === brand ? a.brand : a.competitors[e.name])?.mentioned === true,
      ).length,
    }))
    const votes = counts.reduce((n, c) => n + c.mentions, 0)
    return {
      promptScope,
      questions,
      planned,
      eligible,
      missing: planned - eligible,
      complete,
      votes,
      entities: counts.map((c) => ({
        ...c,
        mentionRate: complete ? rate(c.mentions, eligible) : null,
        shareOfVoice: complete ? rate(c.mentions, votes) : null,
      })),
    }
  })
}
