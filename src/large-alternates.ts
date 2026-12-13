import { writeFileSync } from 'node:fs'
import { SaxesParser } from 'saxes'
import { GwgError, webUrl } from './model.js'

export type SitemapAlternateRecord = {
  url: string
  hreflang: { language: string; url: string }[]
  hreflangIncomplete: boolean
}

/**
 * The crawler has already validated the whole document with parseSitemap.
 * Re-read only documents with language annotations. Buffer a single entry,
 * including declarations before loc, and never enqueue alternate URLs.
 */
export function saveSitemapAlternates(
  body: string,
  admitted: Map<string, number>,
  fd: number,
  notes: Set<string>,
) {
  const parser = new SaxesParser({ xmlns: true })
  let depth = 0,
    count = 0,
    locations = 0,
    permitted = false,
    loc = '',
    inLoc = false
  let entry: SitemapAlternateRecord | undefined
  const omit = () => {
    if (entry) entry.hreflangIncomplete = true
    notes.add(
      'Invalid, non-XHTML or excess sitemap hreflang declarations were omitted. The limit is 100 per entry.',
    )
  }
  parser.on('doctype', () => {
    throw new GwgError(
      'XML_DOCTYPE',
      'Sitemap DOCTYPE declarations are not accepted.',
    )
  })
  parser.on('opentag', (tag) => {
    depth++
    if (depth === 1 && tag.local !== 'urlset')
      throw new GwgError('SITEMAP_FORMAT', 'Expected a sitemap urlset.')
    if (depth === 2 && tag.local === 'url') {
      entry = { url: '', hreflang: [], hreflangIncomplete: false }
      locations = 0
      permitted = false
    }
    if (!entry || depth !== 3) return
    if (tag.local === 'loc') {
      locations++
      loc = ''
      inLoc = true
      return
    }
    if (tag.local !== 'link' || !tag.attributes.hreflang) return
    const language = tag.attributes.hreflang.value.trim()
    const rel = tag.attributes.rel?.value.toLowerCase().split(/\s+/)
    if (
      tag.uri !== 'http://www.w3.org/1999/xhtml' ||
      !rel?.includes('alternate') ||
      !language ||
      language.length > 40 ||
      entry.hreflang.length >= 100
    ) {
      omit()
      return
    }
    try {
      const url = webUrl(tag.attributes.href?.value.trim() ?? '')
      entry.hreflang.push({ language, url })
    } catch {
      omit()
    }
  })
  const append = (value: string) => {
    if (inLoc && depth === 3) loc += value
  }
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', () => {
    if (entry && depth === 3 && inLoc) {
      inLoc = false
      try {
        entry.url = webUrl(loc.trim())
        // Consume every admitted occurrence, even if it has no declarations.
        // A duplicate beyond the seed cap cannot provide evidence.
        const remaining = admitted.get(entry.url) ?? 0
        permitted = remaining > 0
        if (permitted) admitted.set(entry.url, remaining - 1)
      } catch {
        entry.url = ''
      }
      loc = ''
    }
    if (entry && depth === 2) {
      if (entry.hreflang.length || entry.hreflangIncomplete) {
        if (locations !== 1 || !permitted) {
          notes.add(
            'Sitemap hreflang sources with ambiguous, invalid or out-of-scope locations were skipped.',
          )
        } else {
          try {
            writeFileSync(fd, `${JSON.stringify(entry)}\n`)
          } catch {
            throw new GwgError(
              'CRAWL_IO',
              'Unable to write sitemap hreflang records. Check storage space and resume the crawl.',
            )
          }
          count++
        }
      }
      entry = undefined
    }
    depth--
  })
  parser.write(body).close()
  return count
}
