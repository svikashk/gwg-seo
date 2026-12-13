import { parseHTML } from 'linkedom'
import { CrawlSession } from '../crawl.js'
import { type Finding, failure, report, webUrl } from '../model.js'
import { Network } from '../network.js'
import { fetchHtmlPage } from './page-meta.js'
import { finding } from './search-lib.js'
import { type RunContext, round } from './shared.js'

export type ImageInfo = {
  format: 'png' | 'jpeg' | 'gif' | 'webp' | 'svg' | 'unknown'
  width: number | null
  height: number | null
}

/**
 * Read image format and pixel dimensions from the first bytes of a file
 * (PNG IHDR, GIF logical screen, WebP VP8/VP8L/VP8X, JPEG SOF marker).
 * Never decodes pixels. Returns nulls when the header is incomplete.
 */
export function imageDimensions(bytes: Uint8Array): ImageInfo {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const none = (format: ImageInfo['format']): ImageInfo => ({
    format,
    width: null,
    height: null,
  })
  if (
    b.length >= 8 &&
    b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return b.length >= 24 && b.toString('latin1', 12, 16) === 'IHDR'
      ? { format: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
      : none('png')
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6)))
    return b.length >= 10
      ? { format: 'gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
      : none('gif')
  if (
    b.length >= 12 &&
    b.toString('latin1', 0, 4) === 'RIFF' &&
    b.toString('latin1', 8, 12) === 'WEBP'
  ) {
    const chunk = b.toString('latin1', 12, 16)
    if (chunk === 'VP8 ' && b.length >= 30)
      return {
        format: 'webp',
        width: b.readUInt16LE(26) & 0x3fff,
        height: b.readUInt16LE(28) & 0x3fff,
      }
    if (chunk === 'VP8L' && b.length >= 25) {
      const b1 = b[22] ?? 0,
        b2 = b[23] ?? 0,
        b3 = b[24] ?? 0
      return {
        format: 'webp',
        width: 1 + (((b1 & 0x3f) << 8) | (b[21] ?? 0)),
        height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
      }
    }
    if (chunk === 'VP8X' && b.length >= 30)
      return {
        format: 'webp',
        width: 1 + b.readUIntLE(24, 3),
        height: 1 + b.readUIntLE(27, 3),
      }
    return none('webp')
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2
    while (i + 3 < b.length) {
      if (b[i] !== 0xff) return none('jpeg')
      const marker = b[i + 1] ?? 0
      if (marker === 0xff) {
        i++
        continue
      }
      if (
        marker === 0xd8 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        i += 2
        continue
      }
      if (marker === 0xd9 || marker === 0xda) return none('jpeg')
      const length = b.readUInt16BE(i + 2)
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        ![0xc4, 0xc8, 0xcc].includes(marker)
      )
        return i + 9 <= b.length
          ? {
              format: 'jpeg',
              height: b.readUInt16BE(i + 5),
              width: b.readUInt16BE(i + 7),
            }
          : none('jpeg')
      i += 2 + length
    }
    return none('jpeg')
  }
  const head = b.toString('utf8', 0, Math.min(b.length, 2048)).trimStart()
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head))
    return none('svg')
  return none('unknown')
}

/**
 * X card image limits from the X developer card documentation: images under
 * 5 MB, JPG/PNG/WEBP/GIF (no SVG), at most 4096x4096; summary is 1:1 with a
 * 144x144 minimum, summary_large_image is 2:1 with a 300x157 minimum.
 */
export const X_CARD_IMAGE = {
  maxBytes: 5 * 1024 * 1024,
  maxSide: 4096,
  formats: ['jpeg', 'png', 'webp', 'gif'],
  summary: { ratio: 1, minWidth: 144, minHeight: 144 },
  summary_large_image: { ratio: 2, minWidth: 300, minHeight: 157 },
} as const

/** ogp.me required properties. */
export const OG_REQUIRED = ['og:title', 'og:type', 'og:image', 'og:url']
/** ogp.me optional properties worth setting for link previews. */
export const OG_RECOMMENDED = [
  'og:description',
  'og:site_name',
  'og:locale',
  'og:image:alt',
  'og:image:width',
  'og:image:height',
]

/** Collect Open Graph and X card tags and resolve the values X falls back to. */
export function extractSocialTags(html: string, pageUrl: string) {
  const { document } = parseHTML(html)
  const og: Record<string, string[]> = {}
  const twitter: Record<string, string> = {}
  for (const m of Array.from(document.querySelectorAll('meta')).slice(0, 500)) {
    const key = (
      m.getAttribute('property') ??
      m.getAttribute('name') ??
      ''
    ).toLowerCase()
    const value = (m.getAttribute('content') ?? '').trim().slice(0, 2000)
    if (!value) continue
    if (key.startsWith('og:')) {
      const k = key === 'og:image:url' ? 'og:image' : key
      og[k] = [...(og[k] ?? []), value].slice(0, 10)
    } else if (key.startsWith('twitter:') && !(key in twitter))
      twitter[key] = value
  }
  const first = (k: string) => og[k]?.[0] ?? ''
  const pick = (t: string, o: string) =>
    twitter[t]
      ? { value: twitter[t] ?? '', source: t }
      : first(o)
        ? { value: first(o), source: `${o} (fallback)` }
        : { value: '', source: 'missing' }
  const resolve = (v: string) => {
    if (!v) return { url: '', relative: false }
    try {
      return { url: webUrl(v, pageUrl), relative: !/^https?:\/\//i.test(v) }
    } catch {
      return { url: '', relative: false }
    }
  }
  const card = twitter['twitter:card'] ?? ''
  const x = {
    card: card || null,
    effectiveCard: card || (first('og:title') ? 'summary' : null),
    title: pick('twitter:title', 'og:title'),
    description: pick('twitter:description', 'og:description'),
    image: pick('twitter:image', 'og:image'),
    imageAlt: pick('twitter:image:alt', 'og:image:alt'),
    site: twitter['twitter:site'] ?? '',
    creator: twitter['twitter:creator'] ?? '',
  }
  return {
    og,
    twitter,
    missingRequired: OG_REQUIRED.filter((k) => !first(k)),
    missingRecommended: OG_RECOMMENDED.filter((k) => !first(k)),
    ogImage: resolve(first('og:image')),
    xImage: resolve(x.image.value),
    x,
  }
}

/** Compare image facts with X card limits; pure. */
export function checkCardImage(
  image: {
    url: string
    status: number | null
    contentType: string
    bytes: number | null
    info: ImageInfo
  },
  card: string,
  pageUrl: string,
): Finding[] {
  const f: Finding[] = []
  const at = `${image.url}`
  if (image.status !== 200) {
    f.push(
      finding(
        'social-image-unreachable',
        pageUrl,
        `Share image ${at} returned ${image.status === null ? 'no response' : `HTTP ${image.status}`}.`,
        'Open the image URL in a private window; it must return 200 without a login or cookie.',
        'error',
      ),
    )
    return f
  }
  const fmt = image.info.format
  if (!(X_CARD_IMAGE.formats as readonly string[]).includes(fmt))
    f.push(
      finding(
        'social-image-format',
        pageUrl,
        `Share image is ${fmt === 'unknown' ? `an unrecognized format (${image.contentType || 'no content-type'})` : fmt.toUpperCase()}; X cards accept JPG, PNG, WEBP or GIF.`,
        'Export the image as PNG or JPG and update og:image and twitter:image.',
        'error',
      ),
    )
  else if (!/^image\//i.test(image.contentType))
    f.push(
      finding(
        'social-image-content-type',
        pageUrl,
        `Share image bytes are ${fmt.toUpperCase()} but served as "${image.contentType || 'none'}".`,
        `Check the response headers for ${at} and serve image/${fmt}.`,
      ),
    )
  if (image.bytes !== null && image.bytes >= X_CARD_IMAGE.maxBytes)
    f.push(
      finding(
        'social-image-heavy',
        pageUrl,
        `Share image is ${round(image.bytes / 1048576, 1)} MB; X card images must be under 5 MB.`,
        'Compress or resize the image and confirm Content-Length drops below 5 MB.',
        'error',
      ),
    )
  const { width, height } = image.info
  if (width && height) {
    const spec =
      card === 'summary_large_image'
        ? X_CARD_IMAGE.summary_large_image
        : X_CARD_IMAGE.summary
    if (width < spec.minWidth || height < spec.minHeight)
      f.push(
        finding(
          'social-image-small',
          pageUrl,
          `Share image is ${width}x${height}; ${card || 'summary'} cards need at least ${spec.minWidth}x${spec.minHeight}.`,
          'Replace with a larger image and re-check the card preview after X recrawls.',
        ),
      )
    if (width > X_CARD_IMAGE.maxSide || height > X_CARD_IMAGE.maxSide)
      f.push(
        finding(
          'social-image-oversize',
          pageUrl,
          `Share image is ${width}x${height}; X accepts at most 4096x4096.`,
          'Resize the image below 4096 px on each side.',
        ),
      )
    const ratio = width / height
    if (10 * Math.abs(width - height * spec.ratio) > height * spec.ratio)
      f.push(
        finding(
          'social-image-aspect',
          pageUrl,
          `Share image ratio is ${round(ratio, 2)}:1; ${card || 'summary'} cards use ${spec.ratio}:1, so the preview may be cropped.`,
          'Check which part of the image survives a center crop, or supply an image at the card ratio.',
        ),
      )
  }
  return f
}

export async function socialCards(input: { url: string }, ctx: RunContext) {
  const response = await fetchHtmlPage(input.url, ctx)
  const tags = extractSocialTags(response.body, response.url)
  const u = response.url
  const findings: Finding[] = []
  const reasons = [
    'Fetched HTML only; JavaScript was not executed.',
    'Image dimensions come from file headers in the first 64 KB; pixels are not decoded.',
  ]
  if (response.status >= 400) {
    reasons.push(
      `HTTP ${response.status}. The response describes an error page. No image was requested.`,
    )
    findings.push(
      finding(
        'page-http-error',
        u,
        `The page returned HTTP ${response.status}.`,
        'Restore the page before checking its preview.',
        'error',
      ),
    )
  } else {
    if (
      (tags.og['og:image']?.[0] && !tags.ogImage.url) ||
      (tags.x.image.value && !tags.xImage.url)
    )
      findings.push(
        finding(
          'social-image-invalid',
          u,
          'An Open Graph or X image value could not be resolved as a public web URL.',
          'Supply an absolute HTTPS image URL without credentials.',
          'error',
        ),
      )
    if (tags.missingRequired.length)
      findings.push(
        finding(
          'og-required-missing',
          u,
          `Missing Open Graph required properties: ${tags.missingRequired.join(', ')}.`,
          'View source and add the missing <meta property="og:..."> tags in <head>.',
          tags.missingRequired.includes('og:image') ||
            tags.missingRequired.includes('og:title')
            ? 'error'
            : 'review',
        ),
      )
    if (!tags.x.card)
      findings.push(
        finding(
          'twitter-card-missing',
          u,
          `No twitter:card tag; X ${tags.x.effectiveCard ? 'may fall back to a summary card from Open Graph' : 'has no card to render'}.`,
          'Add <meta name="twitter:card" content="summary_large_image"> (or summary) and post a test link.',
        ),
      )
    if (tags.ogImage.relative)
      findings.push(
        finding(
          'og-image-relative',
          u,
          `og:image is a relative URL (${tags.og['og:image']?.[0]}).`,
          'Use an absolute https:// URL; some preview crawlers do not resolve relative image URLs.',
        ),
      )
    if (tags.xImage.url && !tags.x.imageAlt.value)
      findings.push(
        finding(
          'social-image-alt-missing',
          u,
          'No twitter:image:alt or og:image:alt describes the share image.',
          'Add a short description of the image (X allows up to 420 characters).',
        ),
      )
  }
  let image: {
    url: string
    status: number | null
    contentType: string
    bytes: number | null
    bytesRead: number
    info: ImageInfo
    error?: string
  } | null = null
  if (tags.xImage.url && response.status < 400) {
    const network = new Network({
      timeoutMs: 8000,
      ...ctx.network,
      maxRequests: Math.min(8, ctx.network?.maxRequests ?? 8),
    })
    try {
      const session = new CrawlSession({}, network)
      const r = await network.prefix(tags.xImage.url, 65_536, (target) =>
        session.beforePage(target),
      )
      const length = Number(r.headers['content-length'])
      image = {
        url: r.url,
        status: r.status,
        contentType:
          (r.headers['content-type'] ?? '').split(';')[0]?.trim() ?? '',
        bytes:
          Number.isFinite(length) && r.headers['content-length']
            ? length
            : r.complete
              ? r.raw.length
              : null,
        bytesRead: r.raw.length,
        info: imageDimensions(r.raw),
      }
      if (image.bytes === null)
        reasons.push(
          'The image server sent no Content-Length, so file size is unknown.',
        )
    } catch (error) {
      image = {
        url: tags.xImage.url,
        status: null,
        contentType: '',
        bytes: null,
        bytesRead: 0,
        info: { format: 'unknown', width: null, height: null },
        error: failure(error).code,
      }
    }
    findings.push(...checkCardImage(image, tags.x.effectiveCard ?? '', u))
  }
  const ratio =
    image?.info.width && image.info.height
      ? round(image.info.width / image.info.height, 3)
      : null
  const result = report(
    'page.social-cards',
    {
      url: u,
      status: response.status,
      openGraph: {
        tags: tags.og,
        missingRequired: tags.missingRequired,
        missingRecommended: tags.missingRecommended,
      },
      x: { tags: tags.twitter, resolved: tags.x },
      image: image ? { ...image, aspectRatio: ratio } : null,
    },
    reasons,
    findings,
  )
  if (response.status >= 400) result.coverage.status = 'unavailable'
  return result
}
