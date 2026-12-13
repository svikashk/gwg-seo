import { webUrl } from './model.js'

// Split link-values without breaking commas in a URI reference, punctuation in
// quoted titles, or escaped double quotes. A broken final link is unobserved.
function splitLinks(raw: string, delimiter: string) {
  const parts: string[] = []
  let start = 0,
    quote = false,
    uri = false
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (uri) {
      if (c === '>') uri = false
    } else if (quote) {
      if (c === '\\') i++
      else if (c === '"') quote = false
    } else if (c === '"') quote = true
    else if (c === '<') uri = true
    else if (c === delimiter) {
      parts.push(raw.slice(start, i).trim())
      start = i + 1
    }
  }
  if (!uri && !quote) parts.push(raw.slice(start).trim())
  return { parts, incomplete: uri || quote }
}

/** Only HTTP alternate links carrying a language and applying to this
 * response URL. Anchor can change the context URI, so skip it explicitly. */
export function httpAlternates(header: string, base: string) {
  const { parts, incomplete } = splitLinks(header, ',')
  const links: { url: string; language: string; source: 'http' }[] = []
  let omitted = incomplete
  for (const part of parts) {
    if (!/hreflang/i.test(part)) continue
    const end = part.indexOf('>')
    if (end < 1 || part[0] !== '<') {
      omitted = true
      continue
    }
    const params = parameters(part.slice(end + 1))
    const relations = params.get('rel') ?? []
    if (
      !relations.some((value) =>
        value.toLowerCase().split(/\s+/).includes('alternate'),
      )
    )
      continue
    if (
      params.has('anchor') ||
      relations.length !== 1 ||
      !part.slice(1, end).trim()
    ) {
      omitted = true
      continue
    }
    try {
      const url = webUrl(part.slice(1, end), base)
      for (const language of params.get('hreflang') ?? []) {
        if (!language.trim() || language.length > 40 || links.length >= 50) {
          omitted = true
          continue
        }
        links.push({ url, language: language.trim(), source: 'http' })
      }
    } catch {
      omitted = true
    }
  }
  return { links, omitted }
}

function parameters(raw: string) {
  const params = new Map<string, string[]>()
  for (const field of splitLinks(raw, ';').parts) {
    const eq = field.indexOf('=')
    if (eq < 1) continue
    const key = field.slice(0, eq).trim().toLowerCase()
    let val = field.slice(eq + 1).trim()
    if (val.startsWith('"') && val.endsWith('"'))
      val = val.slice(1, -1).replace(/\\(.)/g, '$1')
    const values = params.get(key) ?? []
    values.push(val)
    params.set(key, values)
  }

  return params
}

/** Resolve relative headers against the response, independently of HTML base. */
export function httpCanonicals(header: string, base: string) {
  const { parts, incomplete } = splitLinks(header, ',')
  let count = 0,
    invalid = false,
    first = '',
    omitted = incomplete
  for (const part of parts) {
    const end = part.indexOf('>')
    if (end < 1 || part[0] !== '<') {
      if (/canonical/i.test(part)) omitted = true
      continue
    }
    const params = parameters(part.slice(end + 1))
    const rel = params.get('rel') ?? []
    if (!rel.some((r) => r.toLowerCase().split(/\s+/).includes('canonical')))
      continue
    if (params.has('anchor')) {
      omitted = true
      continue
    }
    count++
    const href = part.slice(1, end).trim()
    if (!href || rel.length !== 1) {
      invalid = true
      continue
    }
    try {
      const url = webUrl(href, base)
      if (!first) first = url
    } catch {
      invalid = true
    }
  }
  return { count, invalid, first, omitted }
}
