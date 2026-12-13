import { createHash } from 'node:crypto'
import { LARGE_LIMITS, type LargePage, openLargeCrawl } from '../large-crawl.js'
import { jsonLines } from '../large-store.js'
import { GwgError, webUrl } from '../model.js'
import type { RunContext } from './shared.js'
import { storeOf } from './technical-crawl.js'
import { template } from './technical-site.js'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const corrupt = () =>
  new GwgError(
    'STORE_FORMAT',
    'The saved crawl records are inconsistent. Start a fresh crawl before sampling.',
  )

// Keep counts, then retain only the chosen groups' lowest URL hashes. Even a
// million pages under one path require at most maxPages candidate URLs.
export async function selectCrawlSample<T extends object>(
  ctx: RunContext,
  crawlId: string,
  start: string,
  maxPages: number,
  purpose: 'render-sample-v1' | 'crux-sample-v1',
  limits: T,
  templateOffset: number,
  confirmSample?: string,
) {
  const { meta, state, files } = await openLargeCrawl(storeOf(ctx), crawlId)
  if (meta.start !== start || meta.origin !== new URL(start).origin)
    throw new GwgError(
      'SCOPE_MISMATCH',
      'Use the exact start URL of this saved crawl.',
    )
  if (state.status !== 'complete' || state.frontierRemaining)
    throw new GwgError(
      'CRAWL_UNFINISHED',
      'Finish or resume site.crawl-large before previewing a sample.',
    )
  if (
    !Number.isSafeInteger(state.records) ||
    state.records < 0 ||
    state.records > LARGE_LIMITS.maxPages
  )
    throw corrupt()
  const counts = new Map<string, number>()
  let eligiblePages = 0,
    excludedQueries = 0,
    chars = 0
  function scan(accept: (url: string, key: string) => void) {
    let queries = 0
    const digest = createHash('sha256')
    let n = 0
    for (const row of jsonLines<LargePage>(files.records)) {
      if (
        !row ||
        row.i !== n++ ||
        n > state.records ||
        typeof row.url !== 'string' ||
        webUrl(row.url) !== row.url ||
        new URL(row.url).origin !== meta.origin
      )
        throw corrupt()
      digest.update(JSON.stringify(row)).update('\n')
      if (
        row.status !== 200 ||
        row.error ||
        !['indexable', 'canonicalized', 'noindex'].includes(row.ix)
      )
        continue
      if (row.url.includes('?')) {
        queries++
        continue
      }
      accept(row.url, template(row.url))
    }
    if (n !== state.records) throw corrupt()
    excludedQueries = queries
    return digest.digest('hex')
  }
  function count(_url: string, key: string) {
    const prior = counts.get(key) ?? 0
    if (!prior) chars += key.length
    if (chars > 32_000_000)
      throw new GwgError(
        'SAMPLE_LIMIT',
        'Too many long template paths. Limit the saved crawl to a smaller section.',
      )
    counts.set(key, prior + 1)
    eligiblePages++
  }
  const source = scan(count)
  if (templateOffset > 0 && templateOffset >= counts.size)
    throw new GwgError(
      'INVALID_INPUT',
      'The template offset is outside this sample. Use nextTemplateOffset from a previous preview.',
    )
  const chosen = [...counts]
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
    .slice(templateOffset, templateOffset + maxPages)
  const slots = new Map(
    chosen.map(([key]) => [key, [] as { url: string; rank: string }[]]),
  )
  const groups = chosen.map(([key, eligible]) => ({
    template: key,
    eligible,
    selected: 0,
  }))
  const order = []
  const target = Math.min(
    maxPages,
    groups.reduce((n, g) => n + g.eligible, 0),
  )
  while (order.length < target) {
    for (const group of groups) {
      if (order.length >= maxPages) break
      if (group.selected < group.eligible)
        order.push({ group, index: group.selected++ })
    }
  }
  const quotas = new Map(groups.map((g) => [g.template, g.selected]))
  const check = scan((url, key) => {
    const list = slots.get(key)
    if (!list) return
    const rank = hash(url)
    const limit = quotas.get(key) as number
    if (list.length === limit && rank > (list.at(-1)?.rank ?? '')) return
    if (list.some((x) => x.url === url)) throw corrupt()
    list.push({ url, rank })
    list.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0))
    if (list.length > limit) list.pop()
  })
  if (check !== source) throw corrupt()
  const selected = order.map(({ group, index }) => {
    const item = slots.get(group.template)?.[index]
    if (!item) throw corrupt()
    return { url: item.url, template: group.template }
  })
  const digest = hash(
    JSON.stringify([purpose, meta, state, source, limits, selected]),
  )
  if (confirmSample && confirmSample !== digest)
    throw new GwgError(
      'SAMPLE_CHANGED',
      'The crawl or settings changed. Preview again without confirmSample and review the selected pages.',
    )
  return {
    crawlId,
    digest,
    completedAt: state.updatedAt,
    records: state.records,
    eligiblePages,
    excludedQueries,
    eligibleTemplates: counts.size,
    omittedTemplates: counts.size - groups.length,
    templateOffset,
    nextTemplateOffset:
      templateOffset + groups.length < counts.size
        ? templateOffset + groups.length
        : null,
    limits,
    selected,
    groups,
  }
}

export async function renderSample(
  ctx: RunContext,
  crawlId: string,
  start: string,
  maxPages: number,
  timeoutMs: number,
  templateOffset: number,
  confirmSample?: string,
) {
  const limits = {
    templateOffset,
    maxPages,
    timeoutMs,
    networkTimeoutMs: ctx.network?.timeoutMs ?? 15000,
    maxRequests: ctx.network?.maxRequests ?? 250,
    maxBytes: ctx.network?.maxBytes ?? 32_000_000,
    allowPrivate: ctx.network?.allowPrivate === true,
  }

  const plan = await selectCrawlSample(
    ctx,
    crawlId,
    start,
    maxPages,
    'render-sample-v1',
    limits,
    templateOffset,
    confirmSample,
  )
  return {
    ...plan,
    mode: confirmSample ? 'render' : 'preview',
    groups: plan.groups.map((g) => ({
      ...g,
      compared: 0,
      failed: 0,
      unattempted: g.selected,
      withFindings: 0,
      withBlockedRequests: 0,
    })),
  }
}
