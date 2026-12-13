import {
  isPublicHost,
  openRenderer,
  RENDER_USER_AGENT,
  type Renderer,
} from '../browser.js'
import { CrawlSession } from '../crawl.js'
import { inspectHtml, type Page } from '../html.js'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import { replayDocument, sampleHtml } from './render-replay.js'
import { renderSample } from './render-sample.js'
import type { RunContext } from './shared.js'

export type RenderCompareInput = {
  url: string
  urls?: string[]
  crawlId?: string
  templateOffset?: number
  confirmSample?: string
  maxPages?: number
  timeoutMs?: number
}

const sentences = (text: string) =>
  text
    .split(/(?<=[.!?])\s+|\s{2,}/)
    .map((s) => s.trim())
    .filter((s) => s.split(/\s+/).length >= 8)

function snapshot(page: Page) {
  const origin = new URL(page.url).origin
  const internal = new Set(
    page.links
      .filter((l) => {
        try {
          return new URL(l.url).origin === origin
        } catch {
          return false
        }
      })
      .map((l) => l.url),
  )
  return {
    title: page.title,
    description: page.description,
    canonical: page.canonicals[0] ?? '',
    robots: page.robots.join(', '),
    h1: page.headings,
    wordCount: page.wordCount,
    internalLinks: internal.size,
    structuredDataTypes: page.structuredData.types,
    internal,
  }
}

const MAX_PAGES = 25,
  RUN_BUDGET_MS = 300_000

export async function renderCompare(
  input: RenderCompareInput,
  ctx: RunContext,
) {
  const start = webUrl(input.url),
    origin = new URL(start).origin
  const maxPages = Math.min(MAX_PAGES, input.maxPages ?? 5)
  const timeoutMs = input.timeoutMs ?? 30000
  const allowPrivate = ctx.network?.allowPrivate === true
  const session = new CrawlSession(ctx.network, undefined, !!input.crawlId)
  if (
    (input.crawlId && input.urls) ||
    ((input.confirmSample || input.templateOffset !== undefined) &&
      !input.crawlId)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use crawlId without urls. Both templateOffset and confirmSample require a saved crawl.',
    )
  const sample = input.crawlId
    ? await renderSample(
        ctx,
        input.crawlId,
        start,
        maxPages,
        timeoutMs,
        input.templateOffset ?? 0,
        input.confirmSample,
      )
    : undefined
  const reasons: string[] = []
  const sampleNotes = [
    'Groups replace the last path segment with *. These URL patterns may span different layouts. Each round samples the largest groups first, using URL hashes within each group.',
    'Eligible records are same-origin HTTP 200 HTML without query strings, including noindex and canonicalized pages. Coverage applies only to this saved crawl.',
    'Confirmation fetches fresh HTML and replays it in Chromium. Only same-origin GET resources are eligible. Redirects, new documents, WebSockets and other resource types are restricted.',
  ]
  if (sample && sample.selected.length < sample.eligiblePages)
    reasons.push(
      'Only a sample of eligible pages was selected. Do not extrapolate findings to every page.',
    )
  if (sample && (!sample.selected.length || sample.mode === 'preview')) {
    if (!sample.selected.length)
      reasons.push(
        'No eligible pages were found. Check the saved crawl and its exclusions.',
      )
    const result = report(
      'site.render-compare',
      {
        start,
        limits: { maxPages, timeoutMs },
        sample,
        pages: [],
        failures: [],
        acquisition: { requests: 0, bytes: 0 },
      },
      reasons,
      [],
      [
        ...sampleNotes,
        'Offline selection only. No page was fetched or rendered. Review selected URLs and limits before repeating the inputs with confirmSample set to sample.digest.',
      ],
    )
    if (!sample.selected.length) result.coverage.status = 'unavailable'
    return result
  }
  const notes = [
    ...(sample ? sampleNotes : []),
    'Rendered with headless Chromium in a fresh profile (no cookies or storage). Search engines and AI crawlers render differently or not at all; this shows what JavaScript changes, not what any one crawler indexes.',
    sample
      ? 'The raw and rendered markup share one response. Both X-Robots-Tag fields refer to that response. The word-count ratio does not measure matching text.'
      : 'Robots fields compare meta tags only. X-Robots-Tag values describe separate navigation responses. The raw word-count ratio does not measure matching text.',
    'Interactions (scrolling, clicks, consent banners) were not performed; content behind them is not observed.',
  ]
  const failures: {
    url: string
    stage: string
    code: string
    message: string
  }[] = []
  const pages: unknown[] = []
  const findings: Finding[] = []
  const queue: string[] = []
  if (sample) queue.push(...sample.selected.map((p) => p.url))
  else if (input.urls?.length) for (const u of input.urls) queue.push(webUrl(u))
  else queue.push(start)
  const seen = new Set<string>()
  let renderer: Renderer | undefined
  const deadline = Date.now() + RUN_BUDGET_MS
  try {
    while (queue.length && pages.length + failures.length < maxPages) {
      const url = queue.shift() as string
      if (seen.has(url)) continue
      seen.add(url)
      if (Date.now() > deadline) {
        reasons.push(
          'The run time budget was reached; remaining pages were not rendered.',
        )
        break
      }
      let raw: Page
      let replay: ReturnType<typeof replayDocument> | undefined
      let rawHeader: string,
        browserHeader: string | null = null
      try {
        const response = sample
          ? await sampleHtml(session, url)
          : await session.html(url, new URL(url).origin)
        if (sample) replay = replayDocument(session, response, deadline)
        rawHeader = (response.headers['x-robots-tag'] ?? '').slice(0, 500)
        // Compare markup with markup. HTTP response directives cannot be changed by DOM scripts.
        raw = inspectHtml(
          { ...response, headers: { ...response.headers, 'x-robots-tag': '' } },
          { keepText: true },
        )
        if (raw.status !== 200)
          throw new GwgError(
            'RAW_STATUS',
            `Raw response returned HTTP ${raw.status}. A 200 document is required for a DOM comparison.`,
          )
      } catch (error) {
        failures.push({ url, stage: 'raw', ...failure(error) })
        continue
      }
      // Discover more same-origin pages from the first raw page when no list.
      if (!sample && !input.urls?.length && url === start)
        for (const l of raw.links) {
          if (queue.length + 1 >= maxPages) break
          try {
            if (
              new URL(l.url).origin === origin &&
              !l.nofollow &&
              !seen.has(l.url) &&
              !queue.includes(l.url) &&
              (await session.allowed(l.url))
            )
              queue.push(l.url)
          } catch {}
        }
      if (!allowPrivate && !(await isPublicHost(new URL(url).hostname))) {
        failures.push({
          url,
          stage: 'render',
          code: 'PRIVATE_ADDRESS',
          message:
            'Private and special-use network destinations require allowPrivate=true.',
        })
        continue
      }
      if (Date.now() >= deadline) {
        failures.push({
          url,
          stage: 'render',
          code: 'ACQUISITION_LIMIT',
          message: 'Time budget reached before rendering.',
        })
        break
      }
      renderer ??= await openRenderer()
      let rendered: Page
      let meta: {
        finalUrl: string
        status: number
        blockedRequests: number
        requests: number
        timeMs: number
        pendingRequests?: number
      }
      try {
        const r = await renderer.render(url, {
          allowPrivate,
          timeoutMs: Math.max(1, Math.min(timeoutMs, deadline - Date.now())),
          ...(replay ? { replay } : {}),
          userAgent: RENDER_USER_AGENT,
          maxRequests: 300,
        })
        if (r.status !== 200)
          throw new GwgError(
            'RENDER_STATUS',
            `Browser navigation returned status ${r.status}. A 200 document is required for a DOM comparison.`,
          )
        if (webUrl(r.finalUrl || url) !== webUrl(raw.url))
          throw new GwgError(
            'RENDER_DESTINATION',
            'Raw and rendered final URLs differ. Compare the same destination before diagnosing JavaScript changes.',
          )
        browserHeader = r.xRobotsTag?.slice(0, 500) ?? null
        if (browserHeader !== null && browserHeader !== rawHeader)
          reasons.push(
            'Navigation X-Robots-Tag differed between requests. Inspect the HTTP responses separately from the DOM.',
          )
        if (Buffer.byteLength(r.html) > 5_000_000)
          throw new GwgError('BODY_LIMIT', 'Rendered DOM exceeded 5 MB.')
        meta = {
          finalUrl: r.finalUrl,
          status: r.status,
          blockedRequests: r.blockedRequests,
          requests: r.requests,
          timeMs: r.timeMs,
          ...(r.pendingRequests ? { pendingRequests: r.pendingRequests } : {}),
        }
        rendered = inspectHtml(
          {
            url: webUrl(r.finalUrl || url),
            status: r.status,
            headers: {},
            body: r.html,
            bytes: Buffer.byteLength(r.html),
            redirects: [],
          },
          { keepText: true },
        )
      } catch (error) {
        failures.push({ url, stage: 'render', ...failure(error) })
        if (error instanceof GwgError && error.code === 'RENDERER_MISSING')
          throw error
        continue
      }
      const a = snapshot(raw),
        b = snapshot(rendered)
      const linksOnlyRendered = [...b.internal]
        .filter((u) => !a.internal.has(u))
        .sort()
      const linksOnlyRaw = [...a.internal]
        .filter((u) => !b.internal.has(u))
        .sort()
      const rawSentences = new Set(sentences(raw.text ?? ''))
      const textOnlyRendered = sentences(rendered.text ?? '')
        .filter((s) => !rawSentences.has(s))
        .slice(0, 10)
        .map((s) => s.slice(0, 200))
      const rawShare = b.wordCount ? Math.min(1, a.wordCount / b.wordCount) : 1
      const changed: string[] = []
      for (const key of [
        'title',
        'description',
        'canonical',
        'robots',
      ] as const)
        if (a[key] !== b[key]) changed.push(key)
      if (a.h1.join('\n') !== b.h1.join('\n')) changed.push('h1')
      const typesOnlyRendered = b.structuredDataTypes.filter(
        (t) => !a.structuredDataTypes.includes(t),
      )
      const strip = ({ internal: _i, ...rest }: ReturnType<typeof snapshot>) =>
        rest
      const group = sample?.groups.find(
        (g) =>
          g.template === sample.selected.find((p) => p.url === url)?.template,
      )
      if (group) {
        group.compared++
        if (meta.blockedRequests) group.withBlockedRequests++
      }
      pages.push({
        url,
        ...(group ? { template: group.template } : {}),
        render: meta,
        xRobotsTag: { raw: rawHeader, browser: browserHeader },
        raw: strip(a),
        rendered: strip(b),
        rawWordShare: Math.round(rawShare * 1000) / 1000,
        changedFields: changed,
        linksOnlyRendered: {
          count: linksOnlyRendered.length,
          sample: linksOnlyRendered.slice(0, 20),
        },
        linksOnlyRaw: {
          count: linksOnlyRaw.length,
          sample: linksOnlyRaw.slice(0, 20),
        },
        textOnlyRendered,
        structuredDataOnlyRendered: typesOnlyRendered,
      })
      if (meta.pendingRequests)
        reasons.push(
          'Some resources were pending when Chromium captured the DOM. Verify the final state manually.',
        )
      if (meta.blockedRequests)
        reasons.push(
          'Some browser requests failed or were blocked by policy or limits. Rendering may be incomplete.',
        )
      const add = (
        code: string,
        observation: string,
        verify: string,
        severity: Finding['severity'] = 'review',
      ) => findings.push({ code, severity, url, observation, verify })
      if (b.wordCount >= 150 && rawShare < 0.5)
        add(
          'js-dependent-content',
          `Raw HTML holds ${a.wordCount} words; the rendered page holds ${b.wordCount} (${Math.round(rawShare * 100)}% word-count ratio).`,
          'Compare view-source with the rendered page. Crawlers and AI fetchers that do not run JavaScript only see the raw HTML; consider server-side rendering for the main content.',
          rawShare < 0.2 ? 'error' : 'review',
        )
      if (
        linksOnlyRendered.length >= 5 &&
        linksOnlyRendered.length >= 0.3 * b.internal.size
      )
        add(
          'js-only-links',
          `${linksOnlyRendered.length} of ${b.internal.size} internal links appear only after JavaScript runs.`,
          'Check whether navigation or related links are injected client-side; render them as plain <a href> links in the HTML.',
        )
      if (changed.includes('canonical'))
        add(
          'js-canonical-change',
          `Canonical changes from "${a.canonical || '(none)'}" to "${b.canonical || '(none)'}" after rendering.`,
          'Serve the intended canonical in the raw HTML; conflicting signals are resolved unpredictably.',
          'error',
        )
      if (changed.includes('robots'))
        add(
          'js-robots-change',
          `Robots meta directives change from "${a.robots || '(none)'}" to "${b.robots || '(none)'}" after rendering.`,
          'Serve the intended robots meta in the raw HTML; crawlers may act on either version.',
          'error',
        )
      const softChanges = changed.filter((c) =>
        ['title', 'description', 'h1'].includes(c),
      )
      if (softChanges.length)
        add(
          'js-metadata-change',
          `${softChanges.join(', ')} differ between raw and rendered HTML.`,
          'Make the raw HTML carry the same title, description and H1 the page shows after rendering.',
        )
      if (typesOnlyRendered.length)
        add(
          'js-only-structured-data',
          `JSON-LD types only present after rendering: ${typesOnlyRendered.join(', ')}.`,
          'Inject structured data server-side so non-rendering crawlers can read it.',
        )
    }
  } finally {
    await renderer?.close()
  }
  if (queue.length) reasons.push('Page limit left discovered URLs unrendered.')
  if (failures.length)
    reasons.push('Some pages could not be fetched or rendered; see failures.')
  if (sample) {
    for (const group of sample.groups) {
      const urls = new Set(
        sample.selected
          .filter((p) => p.template === group.template)
          .map((p) => p.url),
      )
      group.failed = failures.filter((f) => urls.has(f.url)).length
      group.withFindings = new Set(
        findings.map((f) => f.url).filter((u) => u && urls.has(u)),
      ).size
      group.unattempted = group.selected - group.compared - group.failed
    }
  }
  const result = report(
    'site.render-compare',
    {
      start,
      limits: { maxPages, timeoutMs },
      pages,
      failures,
      ...(sample
        ? {
            sample,
            acquisition: {
              requests: session.network.requests,
              bytes: session.network.bytes,
            },
          }
        : {}),
    },
    reasons,
    findings,
    [...notes, ...session.policyNotes],
  )
  if (!pages.length) result.coverage.status = 'unavailable'
  return result
}
