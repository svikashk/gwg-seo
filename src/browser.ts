import { lookup } from 'node:dns/promises'
import ipaddr from 'ipaddr.js'
import { GwgError } from './model.js'

/** One page rendered by a real browser engine. */
export type RenderedPage = {
  /** URL requested. */
  url: string
  /** URL after redirects and client-side navigation. */
  finalUrl: string
  /** HTTP status of the main document (0 when unknown). */
  status: number
  /** Navigation response header. Undefined when the renderer did not capture it. */
  xRobotsTag?: string
  /** Serialized DOM after rendering. */
  html: string
  /** Subresource requests refused by the address or budget guard. */
  pendingRequests?: number
  blockedRequests: number
  /** Subresource requests issued by the page. */
  requests: number
  timeMs: number
}
type ReplayResponse = {
  status: number
  headers: Record<string, string>
  body: string | Buffer
}
export type RenderOptions = {
  /** Optional controlled loading of the raw document and guarded resources. */
  replay?: {
    drain: () => Promise<void>
    document: ReplayResponse
    resource: (
      url: string,
      active: () => boolean,
    ) => Promise<ReplayResponse | undefined>
  }
  allowPrivate: boolean
  timeoutMs: number
  userAgent: string
  /** Maximum subresource requests per page before further ones are aborted. */
  maxRequests: number
}
export type Renderer = {
  render(url: string, options: RenderOptions): Promise<RenderedPage>
  close(): Promise<void>
}
export type RendererFactory = () => Promise<Renderer>

export const RENDER_USER_AGENT =
  'Mozilla/5.0 (compatible; GWG-SEO/0.6; +https://www.getwickedgrowth.com/seo) HeadlessChromium'

let injected: RendererFactory | undefined
/**
 * Replace the browser engine (tests and embedders). Pass undefined to restore
 * the default, which loads Playwright on demand.
 */
export function setRenderer(factory: RendererFactory | undefined) {
  injected = factory
}

const hostChecks = new Map<string, Promise<boolean>>()
/** True when every address the host resolves to is public unicast. */
export async function isPublicHost(host: string): Promise<boolean> {
  const bare = host.replace(/^\[|\]$/g, '')
  let pending = hostChecks.get(bare)
  if (!pending) {
    pending = (async () => {
      try {
        const addresses = await lookup(bare, { all: true, verbatim: true })
        return (
          addresses.length > 0 &&
          addresses.every(
            ({ address }) => ipaddr.process(address).range() === 'unicast',
          )
        )
      } catch {
        return false
      }
    })()
    if (hostChecks.size > 5000) hostChecks.clear()
    hostChecks.set(bare, pending)
  }
  return pending
}

/** Open the configured renderer, loading Playwright only now. */
export async function openRenderer(): Promise<Renderer> {
  if (injected) return injected()
  // biome-ignore lint/suspicious/noExplicitAny: optional dependency without types
  let pw: any
  for (const name of ['playwright', 'playwright-core']) {
    try {
      pw = await import(name)
      break
    } catch {}
  }
  if (!pw?.chromium)
    throw new GwgError(
      'RENDERER_MISSING',
      'Browser rendering needs Playwright. In the project where GWG SEO is installed run: npm install playwright && npx playwright install chromium',
    )
  // biome-ignore lint/suspicious/noExplicitAny: optional dependency without types
  let browser: any
  try {
    const channel = process.env.GWG_SEO_BROWSER_CHANNEL
    browser = await pw.chromium.launch({
      headless: true,
      ...(channel === 'chrome' || channel === 'msedge' ? { channel } : {}),
    })
  } catch {
    throw new GwgError(
      'RENDERER_MISSING',
      'Playwright is installed but Chromium could not start. Run npx playwright install chromium, or set GWG_SEO_BROWSER_CHANNEL=chrome to use an installed Chrome.',
    )
  }
  return {
    async render(url, options) {
      const started = Date.now()
      // A fresh context per page: no cookies, storage, or cache carry over.
      const context = await browser.newContext({
        userAgent: options.userAgent,
        serviceWorkers: 'block',
        acceptDownloads: false,
        bypassCSP: false,
      })
      let requests = 0,
        blockedRequests = 0
      let pendingRequests = 0
      let active = true,
        served = false
      try {
        if (options.replay) {
          if (typeof context.routeWebSocket !== 'function')
            throw new GwgError(
              'RENDERER_MISSING',
              'Update Playwright to a version with routeWebSocket support before rendering a crawl sample.',
            )
          await context.routeWebSocket(
            '**/*',
            (ws: { close: () => Promise<void> }) => {
              blockedRequests++
              return ws.close().catch(() => {})
            },
          )
        }
        // biome-ignore lint/suspicious/noExplicitAny: Playwright route type
        await context.route('**/*', async (route: any) => {
          const request = route.request()
          const target = request.url() as string
          if (options.replay) {
            requests++
            const live = () =>
              active && Date.now() - started < options.timeoutMs
            try {
              if (
                live() &&
                requests <= options.maxRequests &&
                request.method() === 'GET'
              ) {
                if (
                  !served &&
                  request.isNavigationRequest() &&
                  target === url
                ) {
                  served = true
                  return await route.fulfill(options.replay.document)
                }
                if (
                  served &&
                  !request.isNavigationRequest() &&
                  [
                    'script',
                    'stylesheet',
                    'image',
                    'font',
                    'xhr',
                    'fetch',
                  ].includes(request.resourceType())
                ) {
                  pendingRequests++
                  const asset = await options.replay
                    .resource(target, live)
                    .finally(() => {
                      pendingRequests--
                    })
                  if (asset && live()) return await route.fulfill(asset)
                }
              }
            } catch {
              /* Preserve failed asset loads in the coverage count. */
            }
            blockedRequests++
            return route.abort('blockedbyclient').catch(() => {})
          }
          let parsed: URL
          try {
            parsed = new URL(target)
          } catch {
            blockedRequests++
            return route.abort()
          }
          if (!['http:', 'https:'].includes(parsed.protocol))
            return route.continue()
          requests++
          if (
            requests > options.maxRequests ||
            (!options.allowPrivate && !(await isPublicHost(parsed.hostname)))
          ) {
            blockedRequests++
            return route.abort('blockedbyclient')
          }
          return route.continue()
        })
        const page = await context.newPage()
        page.setDefaultTimeout(options.timeoutMs)
        const response = await page.goto(url, {
          waitUntil: 'load',
          timeout: options.timeoutMs,
        })
        const left = options.timeoutMs - (Date.now() - started)
        if (left > 500)
          await page
            .waitForLoadState('networkidle', { timeout: Math.min(5000, left) })
            .catch(() => {})
        return {
          url,
          finalUrl: page.url() as string,
          status: (response?.status() as number | undefined) ?? 0,
          xRobotsTag: response
            ? String(response.headers()['x-robots-tag'] ?? '').slice(0, 500)
            : undefined,
          html: (await page.content()) as string,
          blockedRequests,
          ...(pendingRequests ? { pendingRequests } : {}),
          requests,
          timeMs: Date.now() - started,
        }
      } catch (error) {
        if (error instanceof GwgError) throw error
        throw new GwgError(
          'RENDER_FAILED',
          'The browser could not load the page within its time limit.',
        )
      } finally {
        active = false
        await context.close().catch(() => {})
        await options.replay?.drain()
      }
    },
    async close() {
      await browser.close().catch(() => {})
    },
  }
}
