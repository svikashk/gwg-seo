export type RobotsDirectives = {
  noindex: boolean
  nofollow: boolean
  nosnippet: boolean
  noimageindex: boolean
  notranslate: boolean
  maxSnippet: number | null
  maxImagePreview: string | null
  maxVideoPreview: number | null
  unavailableAfter: string | null
  unknown: string[]
}
const empty = (): RobotsDirectives => ({
  noindex: false,
  nofollow: false,
  nosnippet: false,
  noimageindex: false,
  notranslate: false,
  maxSnippet: null,
  maxImagePreview: null,
  maxVideoPreview: null,
  unavailableAfter: null,
  unknown: [],
})
const VALUED = new Set([
  'max-snippet',
  'max-image-preview',
  'max-video-preview',
  'unavailable_after',
])
const FLAGS = new Set([
  'all',
  'noindex',
  'nofollow',
  'none',
  'nosnippet',
  'noimageindex',
  'notranslate',
  'indexifembedded',
  'noarchive',
  'nocache',
])

/**
 * Parse robots rules from meta robots content or an X-Robots-Tag value into
 * groups keyed by user agent ('*' when no prefix). In a header, a token of the
 * form "name: rule" whose name is not a rule is a user-agent prefix that
 * applies to the rules after it.
 */
export function parseRobotsRules(value: string, defaultAgent = '*') {
  const groups = new Map<string, string[]>()
  let agent = defaultAgent
  let last = ''
  for (const raw of value.split(',')) {
    let token = raw.trim()
    if (!token) continue
    const m = token.match(/^([a-z0-9_.-]+)\s*:\s*(.*)$/i)
    if (m && !VALUED.has((m[1] ?? '').toLowerCase())) {
      agent = (m[1] ?? '').toLowerCase()
      token = (m[2] ?? '').trim()
      if (!token) continue
    }
    const name = token.split(':')[0]?.trim().toLowerCase() ?? ''
    if (!FLAGS.has(name) && !VALUED.has(name) && last === 'unavailable_after') {
      // RFC 850 dates contain a comma; rejoin the split date.
      const list = groups.get(agent) ?? []
      list[list.length - 1] = `${list[list.length - 1]}, ${token}`
      continue
    }
    last = name
    const list = groups.get(agent) ?? []
    if (!token.includes(':')) list.push(...token.split(/\s+/))
    else list.push(token)
    groups.set(agent, list)
  }
  return groups
}

/** Combine rule tokens; when rules conflict, the more restrictive one wins. */
export function combineRobots(tokens: string[]): RobotsDirectives {
  const d = empty()
  for (const token of tokens) {
    const idx = token.indexOf(':')
    const name = (idx >= 0 ? token.slice(0, idx) : token).trim().toLowerCase()
    const value = idx >= 0 ? token.slice(idx + 1).trim() : ''
    if (name === 'noindex') d.noindex = true
    else if (name === 'nofollow') d.nofollow = true
    else if (name === 'none') d.noindex = d.nofollow = true
    else if (name === 'nosnippet') d.nosnippet = true
    else if (name === 'noimageindex') d.noimageindex = true
    else if (name === 'notranslate') d.notranslate = true
    else if (name === 'max-snippet' || name === 'max-video-preview') {
      const n = /^-?\d+$/.test(value) ? Number(value) : null
      if (n === null) d.unknown.push(token)
      else {
        const key = name === 'max-snippet' ? 'maxSnippet' : 'maxVideoPreview'
        const cur = d[key]
        d[key] =
          cur === null || cur === -1 ? n : n === -1 ? cur : Math.min(cur, n)
      }
    } else if (name === 'max-image-preview') {
      const order = ['none', 'standard', 'large']
      const v = value.toLowerCase()
      if (!order.includes(v)) d.unknown.push(token)
      else if (
        d.maxImagePreview === null ||
        order.indexOf(v) < order.indexOf(d.maxImagePreview)
      )
        d.maxImagePreview = v
    } else if (name === 'unavailable_after') d.unavailableAfter = value
    else if (!FLAGS.has(name)) d.unknown.push(token.slice(0, 80))
  }
  if (d.maxSnippet === 0) d.nosnippet = true
  return d
}

/** Evaluate each field separately so agent scopes cannot leak across tags. */
export function googleNoindex(fields: string[]) {
  return fields.some((field) => {
    const groups = parseRobotsRules(field)
    return combineRobots([
      ...(groups.get('*') ?? []),
      ...(groups.get('googlebot') ?? []),
    ]).noindex
  })
}
