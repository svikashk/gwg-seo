import { CrawlSession } from '../crawl.js'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import { Network } from '../network.js'
import { finding, parseDate, readSitemaps } from './deep-site-lib.js'
import type { RunContext } from './shared.js'

const ENDPOINT = 'https://api.indexnow.org/indexnow'
const KEY = /^[a-zA-Z0-9-]{8,128}$/

export type IndexNowInput = {
  url: string
  urls?: string[]
  sitemap?: string
  since?: string
  key?: string
  keyLocation?: string
  submit?: boolean
  maxUrls?: number
}

/**
 * Prepare (and only with submit: true, send) an IndexNow notification. The key
 * file must be published on the same host; it is fetched and compared first.
 */
export async function indexNowReport(input: IndexNowInput, ctx: RunContext) {
  const site = new URL(webUrl(input.url))
  const host = site.host
  const reasons: string[] = [
    input.submit
      ? 'submit: true was set, so this run sent a notification to IndexNow. This is the only report that changes anything outside your machine.'
      : 'Dry run: nothing was sent. Set submit: true to notify IndexNow (the only write action in this package).',
  ]
  const findings: Finding[] = []
  const maxUrls = Math.min(input.maxUrls ?? 10000, 10000)
  // 1. Collect URLs.
  let candidates: string[] = []
  let source = 'list'
  if (input.urls?.length) candidates = input.urls
  else {
    source = 'sitemap'
    const session = new CrawlSession(ctx.network ?? {})
    const sm = await readSitemaps(
      session,
      site.href,
      reasons,
      input.sitemap,
      50000,
    )
    const since = input.since ? parseDate(input.since) : Number.NaN
    if (input.since && !Number.isFinite(since))
      throw new GwgError('INVALID_DATE', 'since must be a YYYY-MM-DD date.')
    let noLastmod = 0
    for (const e of sm.entries) {
      if (!input.since) {
        candidates.push(e.loc)
        continue
      }
      const t = e.lastmod ? parseDate(e.lastmod) : Number.NaN
      if (!Number.isFinite(t)) noLastmod++
      else if (t >= since) candidates.push(e.loc)
    }
    if (noLastmod)
      reasons.push(
        `${noLastmod} sitemap entries had no usable lastmod and were excluded by the since filter.`,
      )
    if (!input.since)
      reasons.push(
        'No since date: every sitemap URL was included. IndexNow is meant for changed URLs; prefer a since date.',
      )
  }
  const urls: string[] = [],
    rejected: { url: string; reason: string }[] = []
  for (const raw of candidates) {
    let u: string
    try {
      u = webUrl(raw)
    } catch {
      rejected.push({ url: String(raw).slice(0, 300), reason: 'invalid URL' })
      continue
    }
    if (new URL(u).host !== host) {
      rejected.push({ url: u, reason: `host is not ${host}` })
      continue
    }
    if (!urls.includes(u)) urls.push(u)
  }
  if (urls.length > maxUrls) {
    reasons.push(
      `Kept ${maxUrls} of ${urls.length} URLs (IndexNow allows 10,000 per request).`,
    )
    urls.length = maxUrls
  }
  if (rejected.length)
    reasons.push(
      `${rejected.length} URLs were rejected (other host or invalid).`,
    )
  // 2. Key and key file.
  const key = input.key ?? (ctx.env ?? process.env).INDEXNOW_KEY ?? ''
  let keyLocation = ''
  let keyVerified = false
  if (!key) {
    findings.push(
      finding(
        'indexnow-key-missing',
        site.href,
        'No IndexNow key was supplied (input key or INDEXNOW_KEY).',
        'Generate a key, publish it as https://<host>/<key>.txt, then rerun.',
        'error',
      ),
    )
  } else if (!KEY.test(key)) {
    throw new GwgError(
      'INVALID_INPUT',
      'IndexNow keys are 8-128 characters of letters, digits, and hyphens.',
    )
  } else {
    keyLocation = input.keyLocation
      ? webUrl(input.keyLocation)
      : `${site.protocol}//${host}/${key}.txt`
    if (new URL(keyLocation).host !== host)
      throw new GwgError(
        'INVALID_INPUT',
        'keyLocation must be on the same host as the submitted URLs.',
      )
    try {
      const response = await new Network(ctx.network ?? {}).get(
        keyLocation,
        10_000,
      )
      if (response.status !== 200)
        findings.push(
          finding(
            'indexnow-key-unreachable',
            keyLocation,
            `Key file returned HTTP ${response.status}.`,
            'Publish the key as a UTF-8 text file containing only the key.',
            'error',
          ),
        )
      else if (response.body.trim() !== key)
        findings.push(
          finding(
            'indexnow-key-mismatch',
            keyLocation,
            'Key file content does not match the key.',
            'The file must contain exactly the key, nothing else.',
            'error',
          ),
        )
      else keyVerified = true
    } catch (error) {
      findings.push(
        finding(
          'indexnow-key-unreachable',
          keyLocation,
          `Key file could not be fetched (${failure(error).code}).`,
          'Publish the key file and make sure it is publicly reachable.',
          'error',
        ),
      )
    }
  }
  const payload = {
    host,
    key: key || '<key>',
    ...(input.keyLocation ? { keyLocation } : {}),
    urlList: urls,
  }
  // 3. Submit only when explicitly asked.
  let submission:
    | { endpoint: string; status: number; accepted: boolean; meaning: string }
    | undefined
  if (input.submit) {
    if (!key)
      throw new GwgError(
        'CREDENTIAL_MISSING',
        'Set INDEXNOW_KEY or pass key to submit.',
      )
    if (!keyVerified)
      throw new GwgError(
        'INDEXNOW_KEY_UNVERIFIED',
        'The key file could not be verified on the site; nothing was sent.',
      )
    if (!urls.length)
      throw new GwgError(
        'INDEXNOW_EMPTY',
        'No URLs to submit; nothing was sent.',
      )
    let response: Response
    try {
      response = await (ctx.fetch ?? globalThis.fetch)(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      })
    } catch {
      throw new GwgError('INDEXNOW_NETWORK', 'IndexNow could not be reached.')
    }
    await response.body?.cancel()
    const meanings: Record<number, string> = {
      200: 'URLs received.',
      202: 'URLs received; key validation pending.',
      400: 'Bad request: invalid format.',
      403: 'Key not valid (file missing or content mismatch).',
      422: 'URLs do not belong to the host, or the key does not match the schema.',
      429: 'Too many requests; slow down.',
    }
    submission = {
      endpoint: ENDPOINT,
      status: response.status,
      accepted: response.status === 200 || response.status === 202,
      meaning: meanings[response.status] ?? 'Unexpected response.',
    }
    if (!submission.accepted)
      findings.push(
        finding(
          'indexnow-rejected',
          site.href,
          `IndexNow returned HTTP ${response.status}: ${submission.meaning}`,
          'Fix the cause before resubmitting; repeated bad submissions can be throttled.',
          'error',
        ),
      )
  }
  reasons.push(
    'IndexNow notifies participating engines (Bing, Yandex, Seznam, Naver and others). Google does not use IndexNow. Submission does not guarantee crawling or indexing.',
  )
  const result = report(
    'site.indexnow',
    {
      dryRun: !input.submit,
      host,
      source,
      keyLocation,
      keyVerified,
      urlCount: urls.length,
      rejected: rejected.slice(0, 100),
      payloadPreview: { ...payload, urlList: urls.slice(0, 50) },
      ...(submission ? { submission } : {}),
    },
    reasons,
    findings,
  )
  if (!urls.length) result.coverage.status = 'unavailable'
  return result
}
