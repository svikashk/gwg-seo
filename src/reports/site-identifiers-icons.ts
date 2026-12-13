import { parseHTML } from 'linkedom'
import { SaxesParser } from 'saxes'
import { CrawlSession } from '../crawl.js'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import { imageDimensions } from './page-social.js'
import { finding } from './search-lib.js'
import type { RunContext } from './shared.js'

type Size = { width: number; height: number }
type Icon = {
  rel: string
  url: string | null
  declaredSizes: string
  declaredType: string
  finalUrl: string | null
  httpStatus: number | null
  contentType: string | null
  format: string | null
  dimensions: Size[]
  state: 'observed' | 'unknown' | 'failed' | 'skipped'
  issues: string[]
  bytesRead: number
  bodyComplete: boolean | null
}

const publicUrl = (url: string) => {
  const u = new URL(url)
  return u.origin + u.pathname
}
const mime = (value: string) =>
  (value.split(';')[0] ?? '').trim().toLowerCase().slice(0, 80)
const mimeMatches = (s: string, format: string) =>
  s === `image/${format}` ||
  (format === 'svg' && s === 'image/svg+xml') ||
  (format === 'ico' && ['image/x-icon', 'image/vnd.microsoft.icon'].includes(s))

function svgSize(raw: Buffer, complete: boolean) {
  const parser = new SaxesParser({ xmlns: true })
  let root = false
  const sizes: Size[] = []
  parser.on('opentag', (tag) => {
    if (root) return
    if (tag.local !== 'svg' || tag.uri !== 'http://www.w3.org/2000/svg')
      throw Error('Expected SVG document')
    root = true
    const px = (s?: string) =>
      s && /^\d+(?:\.\d+)?(?:px)?$/.test(s) ? Number.parseFloat(s) : NaN
    const width = px(tag.attributes.width?.value),
      height = px(tag.attributes.height?.value)
    if (
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width > 0 &&
      height > 0
    )
      sizes.push({ width, height })
  })
  try {
    parser.write(raw.toString('utf8'))
    if (complete) parser.close()
    return root ? sizes : null
  } catch {
    return null
  }
}

// Read only bounded 32-bit boxes. A thumbnail or alpha layer can have a
// different ispe property. Accept dimensions only for the primary item.
function avifSize(bytes: Buffer): Size | null {
  function boxes(data: Buffer, offset = 0) {
    const result: { type: string; data: Buffer }[] = []
    while (offset + 8 <= data.length) {
      const size = data.readUInt32BE(offset)
      if (size < 8 || offset + size > data.length) break
      result.push({
        type: data.toString('latin1', offset + 4, offset + 8),
        data: data.subarray(offset + 8, offset + size),
      })
      offset += size
    }
    return result
  }
  const top = boxes(bytes)
  const ftyp = top[0]?.data
  if (!ftyp || ftyp.length < 8) return null
  let avif = false
  for (let i = 0; i + 4 <= ftyp.length; i += 4)
    if (i !== 4 && ['avif', 'avis'].includes(ftyp.toString('latin1', i, i + 4)))
      avif = true
  const meta = top.find((b) => b.type === 'meta')?.data
  if (!meta || !avif) return null
  const children = boxes(meta, 4)
  const pitm = children.find((b) => b.type === 'pitm')?.data
  const iprp = children.find((b) => b.type === 'iprp')?.data
  if (!pitm || !iprp || pitm.length < (pitm[0] === 0 ? 6 : 8)) return null
  const primary = pitm.readUIntBE(4, pitm[0] === 0 ? 2 : 4)
  const props = boxes(iprp)
  const ipco = props.find((b) => b.type === 'ipco')?.data
  if (!ipco) return null
  const items = boxes(ipco)
  for (const { type, data } of props) {
    if (type !== 'ipma' || data.length < 8) continue
    const idBytes = data[0] === 0 ? 2 : 4
    const indexBytes = data.readUInt32BE(0) & 1 ? 2 : 1
    let offset = 8
    const count = data.readUInt32BE(4)
    for (let entry = 0; entry < count; entry++) {
      if (offset + idBytes >= data.length) return null
      const id = data.readUIntBE(offset, idBytes)
      offset += idBytes
      const length = data.readUInt8(offset++)
      for (let i = 0; i < length; i++) {
        if (offset + indexBytes > data.length) return null
        const index =
          data.readUIntBE(offset, indexBytes) & (indexBytes === 2 ? 32767 : 127)
        offset += indexBytes
        const item = items[index - 1]
        if (id !== primary || item?.type !== 'ispe' || item.data.length < 12)
          continue
        const width = item.data.readUInt32BE(4),
          height = item.data.readUInt32BE(8)
        return width && height ? { width, height } : null
      }
    }
  }
  return null
}

function headers(row: Icon, bytes: Buffer, complete: boolean) {
  if (!bytes.length && complete) {
    row.state = 'failed'
    row.issues.push('Empty icon response.')
    return
  }
  if (bytes.length >= 6 && bytes.readUInt32LE(0) === 65536) {
    row.format = 'ico'
    const count = bytes.readUInt16LE(4),
      end = 6 + count * 16
    if (!count || end > bytes.length) {
      row.issues.push('ICO directory is missing or incomplete.')
      return
    }
    const sizes: Size[] = []
    for (let pos = 6; pos < end; pos += 16) {
      const offset = bytes.readUInt32LE(pos + 12),
        size = bytes.readUInt32LE(pos + 8)
      if (offset < end || !size || (complete && offset + size > bytes.length)) {
        row.state = 'failed'
        row.issues.push('ICO directory points outside its image data.')
        return
      }
      if (sizes.length < 64)
        sizes.push({ width: bytes[pos] || 256, height: bytes[pos + 1] || 256 })
    }
    if (count > 64) {
      row.issues.push('ICO directory exceeds the 64-size reporting limit.')
      return
    }
    row.dimensions = sizes
  } else if (bytes.toString('utf8', 0, 256).trimStart().startsWith('<')) {
    const sizes = svgSize(bytes, complete)
    if (!sizes) {
      if (
        /^(?:<!doctype\s+html|<html[\s>])/i.test(
          bytes.toString('utf8', 0, 256).trimStart(),
        ) ||
        row.contentType === 'text/html'
      ) {
        row.state = 'failed'
        row.issues.push('The icon URL returned HTML.')
      } else row.issues.push('Could not confirm an SVG root element.')
      return
    }
    row.format = 'svg'
    row.dimensions = sizes
  } else if (bytes.toString('latin1', 4, 8) === 'ftyp') {
    const size = avifSize(bytes)
    if (!size) {
      row.issues.push(
        'Unsupported container or incomplete primary AVIF dimensions.',
      )
      return
    }
    row.format = 'avif'
    row.dimensions = [size]
  } else {
    const info = imageDimensions(bytes)
    row.format = info.format
    if (!info.width || !info.height) {
      row.issues.push('Unsupported format or inconclusive image header.')
      return
    }
    row.dimensions = [{ width: info.width, height: info.height }]
  }
  row.state = 'observed'
  if (!row.contentType || !mimeMatches(row.contentType, row.format))
    row.issues.push(
      'Response Content-Type is absent or inconsistent with the file header.',
    )
  if (row.declaredType && !mimeMatches(row.declaredType, row.format))
    row.issues.push('Declared type differs from the file header.')
  if (
    row.dimensions.length &&
    !row.dimensions.some((d) => d.width === d.height)
  )
    row.issues.push('No square dimensions found in the header.')
  if (
    row.format !== 'svg' &&
    row.dimensions.every((d) => d.width < 8 || d.height < 8)
  )
    row.issues.push(
      'Every measured size is smaller than 8 pixels on at least one side.',
    )
  if (row.declaredSizes) {
    for (const size of row.declaredSizes.toLowerCase().split(/\s+/)) {
      if (size === 'any' && row.format === 'svg') continue
      if (
        (size === 'any' && row.format !== 'svg') ||
        !/^[1-9]\d*x[1-9]\d*$/.test(size) ||
        (row.format !== 'svg' &&
          !row.dimensions.some((d) => size === `${d.width}x${d.height}`))
      ) {
        row.issues.push(
          'Declared sizes are malformed or inconsistent with the file header.',
        )
        break
      }
    }
  }
}

export async function favicon(
  input: { url: string; includeExternal?: boolean },
  ctx: RunContext,
) {
  const start = webUrl(input.url),
    origin = new URL(start).origin
  const session = new CrawlSession({
    timeoutMs: 8000,
    ...ctx.network,
    maxRequests: Math.min(32, ctx.network?.maxRequests ?? 32),
  })
  const icons: Icon[] = []
  const reasons: string[] = []
  const findings: Finding[] = []
  const response = await session.html(start, origin)
  const pageUrl = publicUrl(response.url)
  let declaredCount = 0
  function result() {
    return report(
      'page.favicon',
      {
        pageUrl,
        pageStatus: response.status,
        declaredCount,
        icons,
        providerCostUsd: 0,
        limitation:
          'Raw HTML and image headers only. No pixel decoding, script execution or verification of search display. URLs omit queries and fragments.',
      },
      [...reasons, ...session.policyNotes],
      findings,
    )
  }
  if (response.status !== 200) {
    reasons.push(
      `Page returned HTTP ${response.status}. Retry with a working public HTML URL.`,
    )
    const out = result()
    out.coverage.status = 'unavailable'
    return out
  }
  const { document } = parseHTML(response.body)
  let base = response.url
  const href = document.querySelector('base[href]')?.getAttribute('href')
  if (href)
    try {
      base = webUrl(href, base)
    } catch {
      reasons.push(
        'Invalid base URL. Resolved relative links against the page URL.',
      )
    }
  const declarations: {
    rel: string
    href: string
    type: string
    sizes: string
  }[] = []
  let ordinary = false
  for (const link of document.querySelectorAll('link[rel]')) {
    const tokens = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/)
    const rel = [
      'icon',
      'apple-touch-icon',
      'apple-touch-icon-precomposed',
      'mask-icon',
    ].find((token) => tokens.includes(token))
    if (!rel) continue
    declaredCount++
    if (rel === 'icon') ordinary = true
    if (declarations.length < 10)
      declarations.push({
        rel,
        href: (link.getAttribute('href') ?? '').trim(),
        type: mime(link.getAttribute('type') ?? ''),
        sizes: (link.getAttribute('sizes') ?? '').trim().slice(0, 256),
      })
  }
  if (declaredCount > 10)
    reasons.push('Only the first ten icon declarations were checked.')
  if (!ordinary) {
    declarations.push({
      rel: 'fallback',
      href: `${origin}/favicon.ico`,
      type: '',
      sizes: '',
    })
    findings.push(
      finding(
        'favicon-declaration',
        pageUrl,
        'No explicit rel="icon" declaration in the fetched HTML.',
        'Add a stable square icon link to the homepage head. Verify the linked asset directly.',
      ),
    )
  }
  const fetchIcon = (target: string) =>
    session.network.prefix(target, 65536, async (next) => {
      if (new URL(next).origin !== origin && !input.includeExternal)
        throw new GwgError('CROSS_ORIGIN', 'Cross-origin request disabled.')
      await session.beforePage(next)
    })
  const cache = new Map<string, ReturnType<typeof fetchIcon>>()
  for (const d of declarations) {
    const row: Icon = {
      rel: d.rel,
      url: null,
      declaredSizes: d.sizes,
      declaredType: d.type,
      finalUrl: null,
      httpStatus: null,
      contentType: null,
      format: null,
      dimensions: [],
      state: 'unknown',
      issues: [],
      bytesRead: 0,
      bodyComplete: null,
    }
    icons.push(row)
    const inline = /^data:/i.test(d.href)
    try {
      if (inline) throw new GwgError('INLINE_DATA', 'Inline icon omitted.')
      if (!d.href) throw new GwgError('MISSING_HREF', 'Missing href.')
      const target = webUrl(d.href, base)
      row.url = publicUrl(target)
      const pending = cache.get(target) ?? fetchIcon(target)
      cache.set(target, pending)
      const asset = await pending
      row.finalUrl = publicUrl(asset.url)
      row.httpStatus = asset.status
      row.bytesRead = asset.raw.length
      row.bodyComplete = asset.complete
      row.contentType = mime(asset.headers['content-type'] ?? '') || null
      if (asset.status === 200) headers(row, asset.raw, asset.complete)
      else {
        row.state = [404, 410].includes(asset.status) ? 'failed' : 'unknown'
        row.issues.push(`Asset returned HTTP ${asset.status}.`)
      }
    } catch (error) {
      const code = failure(error).code
      if (code === 'CROSS_ORIGIN' || code === 'INLINE_DATA')
        row.state = 'skipped'
      if (
        code === 'MISSING_HREF' ||
        (code === 'INVALID_URL' && row.url === null && row.state !== 'skipped')
      )
        row.state = 'failed'
      row.issues.push(
        inline
          ? 'Inline data URL skipped. Embedded icon bytes were omitted.'
          : code === 'CROSS_ORIGIN'
            ? 'Cross-origin icon request skipped.'
            : `Icon check incomplete (${code}).`,
      )
    }
    if (row.state === 'skipped' || row.state === 'unknown')
      reasons.push(...row.issues)
    if (row.issues.length && !(d.rel === 'fallback' && row.httpStatus === 404))
      findings.push(
        finding(
          'favicon-asset',
          row.url ?? pageUrl,
          row.issues.join(' '),
          inline
            ? 'Inspect the data URL in browser developer tools. For a crawlable asset, link an image at a stable public URL.'
            : row.state === 'skipped'
              ? 'If you trust the icon host, rerun with includeExternal enabled.'
              : 'Open the asset, check robots and HTTP status, and match the link type and sizes to a square image.',
          row.state === 'failed' ? 'error' : 'review',
        ),
      )
  }
  return result()
}
