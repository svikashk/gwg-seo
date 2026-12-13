import { createHash } from 'node:crypto'
import { z } from 'zod'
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
  expectedBatch?: string
}

/**
 * Prepare (and only with submit: true, send) an IndexNow notification. The key
 * file must be published on the same host; it is fetched and compared first.
 */
export async function indexNowReport(input: IndexNowInput, ctx: RunContext) {
  const site = new URL(webUrl(input.url))
  const host = site.host
  if (input.urls && (input.sitemap || input.since))
    throw new GwgError(
      'INVALID_INPUT',
      'Choose explicit urls or a sitemap with optional since. Do not combine them.',
    )
  const key = input.key ?? (ctx.env ?? process.env).INDEXNOW_KEY ?? ''
  if (key && !KEY.test(key))
    throw new GwgError(
      'INVALID_INPUT',
      'IndexNow keys are 8-128 characters of letters, digits, and hyphens.',
    )
  const location = input.keyLocation ? new URL(webUrl(input.keyLocation)) : null
  if (location && location.host !== host)
    throw new GwgError(
      'INVALID_INPUT',
      'keyLocation must be on the submitted host.',
    )
  const keyLocation = location?.href ?? (key ? `${site.origin}/${key}.txt` : '')
  const keyFolder = location ? new URL('.', location) : null
  const mode = input.submit
    ? 'A notification was attempted. Check submission.status and accepted.'
    : 'Dry run: no notification was sent. Review the batch and request explicit approval before submit: true.'
  const reasons: string[] = []
  const notes = [mode]
  const findings: Finding[] = []
  const maxUrls = Math.min(input.maxUrls ?? 10000, 10000)
  // 1. Collect URLs.
  let candidates: string[] = []
  let source = 'list'
  if (input.urls?.length) candidates = input.urls
  else {
    source = 'sitemap'
    if (input.since && !z.iso.date().safeParse(input.since).success)
      throw new GwgError(
        'INVALID_DATE',
        'since must be a valid YYYY-MM-DD date.',
      )
    const session = new CrawlSession(ctx.network ?? {})
    const sm = await readSitemaps(
      session,
      site.href,
      reasons,
      input.sitemap,
      50000,
    )
    const since = input.since ? parseDate(input.since) : Number.NaN
    const calendarDay = z.iso.date()
    const timestamp = z.iso.datetime({ offset: true })
    session.network.close()
    let noLastmod = 0
    for (const e of sm.entries) {
      if (!input.since) {
        candidates.push(e.loc)
        continue
      }
      const t =
        e.lastmod &&
        (calendarDay.safeParse(e.lastmod).success ||
          timestamp.safeParse(e.lastmod).success)
          ? parseDate(e.lastmod)
          : Number.NaN
      if (!Number.isFinite(t)) noLastmod++
      else if (t >= since) candidates.push(e.loc)
    }
    if (noLastmod)
      reasons.push(
        `${noLastmod} sitemap entries had no usable lastmod and were excluded by the since filter.`,
      )
    if (!input.since)
      reasons.push(
        'No since date was supplied. Review the selected URLs for actual changes before notifying IndexNow.',
      )
  }
  const urls: string[] = [],
    rejected: { url: string; reason: string }[] = []
  const seen = new Set<string>()
  for (const raw of candidates) {
    let u: string
    try {
      u = webUrl(raw)
    } catch {
      rejected.push({ url: '[invalid URL]', reason: 'invalid URL' })
      continue
    }
    const candidate = new URL(u)
    if (u === keyLocation || (key && u.includes(key))) {
      rejected.push({
        url: '[withheld]',
        reason: 'Key material or verification file in target URL.',
      })
      continue
    }
    if (candidate.host !== host) {
      rejected.push({ url: u, reason: `host is not ${host}` })
      continue
    }
    if (
      keyFolder &&
      (candidate.origin !== keyFolder.origin ||
        !candidate.pathname.startsWith(keyFolder.pathname))
    ) {
      rejected.push({
        url: u,
        reason: 'URL is outside the key file directory.',
      })
      continue
    }
    if (!seen.has(u)) {
      seen.add(u)
      urls.push(u)
    }
  }
  if (urls.length > maxUrls) {
    reasons.push(
      `Kept ${maxUrls} of ${urls.length} URLs (IndexNow allows 10,000 per request).`,
    )
    urls.length = maxUrls
  }
  if (rejected.length)
    reasons.push(
      `${rejected.length} URLs were rejected. Check host, key scope and URL validity.`,
    )
  // The digest identifies the ordered public batch only. Never include key material.
  const batchDigest = createHash('sha256')
    .update(JSON.stringify([host, urls]))
    .digest('hex')
  if (input.expectedBatch && input.expectedBatch !== batchDigest)
    throw new GwgError(
      'INDEXNOW_BATCH_CHANGED',
      'The selected URL batch differs from the preview. Review a new dry run. Nothing was submitted.',
    )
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
  } else {
    const network = new Network(ctx.network ?? {})
    try {
      const origin = new URL(keyLocation).origin
      const response = await network.get(
        keyLocation,
        10000,
        async (next) => new URL(next).origin === origin,
      )
      if (response.status !== 200)
        findings.push(
          finding(
            'indexnow-key-unreachable',
            `${site.origin}/`,
            `Key file returned HTTP ${response.status}.`,
            'Publish the key as a UTF-8 text file containing only the key.',
            'error',
          ),
        )
      else if (response.body.trim() !== key)
        findings.push(
          finding(
            'indexnow-key-mismatch',
            `${site.origin}/`,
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
          `${site.origin}/`,
          `Key file could not be fetched (${failure(error).code}).`,
          'Publish the key file and make sure it is publicly reachable.',
          'error',
        ),
      )
    } finally {
      network.close()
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
      throw new GwgError(
        'INDEXNOW_NETWORK',
        'Delivery is unknown. Check the previous attempt before retrying.',
      )
    }
    await response.body?.cancel().catch(() => undefined)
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
  notes.push(
    'A receipt from IndexNow cannot establish crawling or indexing. Preview fields hide the key and its location. The URL list shows at most 50 entries.',
  )
  if (submission && !submission.accepted)
    reasons.push(
      'The endpoint rejected the notification. Check the response before retrying.',
    )
  const redact = (value: string) => {
    let safe = keyLocation ? value.replaceAll(keyLocation, '[hidden]') : value
    if (key) safe = safe.replaceAll(key, '[hidden]')
    return safe
  }
  for (const f of findings) f.url = redact(f.url)
  const result = report(
    'site.indexnow',
    {
      dryRun: !input.submit,
      host,
      source,
      keyLocation: keyLocation ? '[hidden]' : '',
      keyVerified,
      batchDigest,
      previewOmitted: Math.max(0, urls.length - 50),
      rejectedCount: rejected.length,
      urlCount: urls.length,
      rejected: rejected
        .slice(0, 100)
        .map((r) => ({ ...r, url: redact(r.url) })),
      payloadPreview: {
        host,
        key: key ? '[hidden]' : '<key>',
        ...(location ? { keyLocation: '[hidden]' } : {}),
        urlList: urls.slice(0, 50).map(redact),
      },
      ...(submission ? { submission } : {}),
    },
    [...new Set(reasons.map(redact))],
    findings,
    notes,
  )
  // Keep the activity statement first for existing consumers.
  result.coverage.reasons = [
    mode,
    ...result.coverage.reasons.filter((s) => s !== mode),
  ]
  if (!urls.length) result.coverage.status = 'unavailable'
  return result
}
