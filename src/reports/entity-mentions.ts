// Shared by the local reports and the paste-in browser tracker. No I/O.
export const MENTION_RULE = 'entity-text-v3'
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

function canonicalHost(value: string) {
  return value
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '')
}
function within(h: string, scope: string) {
  return !!scope && (h === scope || h.endsWith(`.${scope}`))
}
function literalHost(name: string) {
  const label = canonicalHost(nameKey(name))
  return /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(label) ? label : ''
}

// A host-shaped literal can match visible text. It never supplies missing
// ownership for provider metadata, checks or attribution.
export function conflictingDomain(entities: Entity[]) {
  const claimed = new Set<string>()
  for (const e of entities) {
    for (const scope of new Set([
      canonicalHost(e.domain),
      literalHost(e.name),
    ])) {
      if (!scope) continue
      if (claimed.has(scope)) return true
      claimed.add(scope)
    }
  }
  return false
}

export function ownsHost(
  host: string,
  domain: string,
  competitors: Entity[] = [],
) {
  const h = canonicalHost(host),
    scope = canonicalHost(domain)
  return (
    within(h, scope) &&
    !competitors.some((c) => {
      const other = canonicalHost(c.domain)
      return other.length >= scope.length && within(h, other)
    })
  )
}

export function hostOwner<T extends { domain: string }>(
  host: string,
  entities: T[],
) {
  const h = canonicalHost(host)
  let winner: T | undefined
  let best = 0
  for (const e of entities) {
    const scope = canonicalHost(e.domain)
    if (scope.length < best || !within(h, scope)) continue
    winner = scope.length === best ? undefined : e
    best = scope.length
  }
  return winner
}

export function hasOverlap(entities: Entity[]) {
  if (conflictingDomain(entities)) return true
  return entities.some((e) => {
    const domain = canonicalHost(e.domain)
    const re = brandPattern(nameKey(e.name))
    return entities.some(
      (other) =>
        other !== e &&
        (within(canonicalHost(other.domain), domain) ||
          within(literalHost(other.name), domain) ||
          (!!e.name.trim() && re.test(nameKey(other.name)))),
    )
  })
}

/** Offset in the normalized text, sufficient for relative order only. */
export function mentionIndex(text: string, entity: Entity) {
  return mentionOrder(text, [entity])[0]?.i ?? -1
}

export function mentionOrder<T extends Entity>(text: string, entities: T[]) {
  const { prose, hosts } = scan(text)
  const names = new Map<T, number>()
  const domains = new Map<T, number>()
  const literals = new Map<string, T>()
  // Sweep from the left, longest first at each offset. Suppress only a
  // contained span. A later standalone occurrence still has its own rank.
  const spans: { start: number; end: number; e: T }[] = []
  for (const e of entities) {
    const name = nameKey(e.name)
    const literal = literalHost(e.name)
    if (literal) literals.set(literal, e)
    if (!name) continue
    const re = brandPattern(name)
    const all = new RegExp(re.source, 'giu')
    for (const m of prose.matchAll(all)) {
      spans.push({ start: m.index, end: m.index + m[0].length, e })
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  let end = 0
  for (const span of spans) {
    if (span.end <= end) continue
    end = span.end
    if (!names.has(span.e)) names.set(span.e, span.start)
  }
  for (const h of hosts) {
    const winner = literals.get(h.value) ?? hostOwner(h.value, entities)
    if (winner && !domains.has(winner)) domains.set(winner, h.index)
  }
  return entities
    .flatMap((e) => {
      const n = names.get(e),
        d = domains.get(e)
      if (n === undefined && d === undefined) return []
      const matchedBy: 'name' | 'domain' | 'both' =
        n === undefined ? 'domain' : d === undefined ? 'name' : 'both'
      return [{ e, i: Math.min(n ?? Infinity, d ?? Infinity), matchedBy }]
    })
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
