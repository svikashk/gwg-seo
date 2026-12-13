import type { RenderOptions } from '../browser.js'
import type { CrawlSession } from '../crawl.js'
import { GwgError, webUrl } from '../model.js'
import type { ResponseData } from '../network.js'

export async function sampleHtml(session: CrawlSession, url: string) {
  await session.beforePage(url)
  const response = await session.network.single(url)
  if (response.status >= 300 && response.status < 400)
    throw new GwgError(
      'REDIRECT_BLOCKED',
      'A selected URL now redirects. Review the destination in a fresh crawl before rendering.',
    )
  if (
    response.status === 200 &&
    !/^(text\/html|application\/xhtml\+xml)(;|$)/i.test(
      response.headers['content-type'] ?? '',
    )
  )
    throw new GwgError('NOT_HTML', 'The selected URL no longer serves HTML.')
  return { ...response, redirects: [] }
}

function replayHeaders(headers: Record<string, string>) {
  const allowed = [
    'content-type',
    'content-security-policy',
    'x-content-type-options',
    'x-robots-tag',
    'cross-origin-resource-policy',
    'cross-origin-embedder-policy',
    'cross-origin-opener-policy',
  ]
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => allowed.includes(key)),
  )
}

/** Chromium receives the same document as the raw parser. Only the crawler
 * opens HTTP requests. Serialize asset reads to share network and pacing limits. */
export function replayDocument(
  session: CrawlSession,
  response: ResponseData,
  deadline: number,
): NonNullable<RenderOptions['replay']> {
  let tail = Promise.resolve()
  const origin = new URL(response.url).origin
  return {
    drain: () => tail,
    document: {
      status: response.status,
      headers: replayHeaders(response.headers),
      body: response.body,
    },
    resource(url, active) {
      const result = tail.then(async () => {
        if (
          !active() ||
          Date.now() >= deadline ||
          webUrl(url) !== url ||
          new URL(url).origin !== origin
        )
          return
        await session.beforePage(url)
        if (!active() || Date.now() >= deadline) return
        let initial = true
        const data = await session.network.prefix(
          url,
          2_000_001,
          async (target) => {
            if (!initial || target !== url)
              throw new GwgError(
                'REDIRECT_BLOCKED',
                'Asset redirects are outside the sample.',
              )
            initial = false
          },
        )
        if (!data.complete || data.status < 200 || data.status >= 300) return
        return {
          status: data.status,
          headers: replayHeaders(data.headers),
          body: data.raw,
        }
      })
      tail = result.then(
        () => {},
        () => {},
      )
      return result
    },
  }
}
