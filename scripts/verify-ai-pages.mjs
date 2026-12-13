/** Opt-in sample. Compare the matched-page calculation with the original
 * in-memory responses. Print only counts and checks, never URLs or tokens. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore, runReport } from '../dist/index.js'

export async function verifyAiPages(site, ctx) {
  const now = ctx.now ?? new Date()
  const day = (n) =>
    new Date(now.getTime() - n * 86400000).toISOString().slice(0, 10)
  const startDate = day(32)
  const sets = [new Map(), new Map()]
  let position = false,
    ambiguous = false
  const get = ctx.google?.fetch ?? fetch
  const capture = async (url, init) => {
    const response = await get(url, init)
    const q = JSON.parse(init.body)
    if (
      response.ok &&
      q.scope === 'generativeAi' &&
      q.dimensions[0] === 'page'
    ) {
      const data = await response.clone().json()
      const set = sets[q.startDate === startDate ? 1 : 0]
      for (const row of data.rows ?? []) {
        if (Object.hasOwn(row, 'position')) position = true
        const path = row.keys[0]
        if (set.has(path)) ambiguous = true
        set.set(path, [row.clicks, row.impressions])
      }
    }
    return response
  }
  const r = await runReport(
    'search.ai-features',
    {
      site,
      startDate,
      endDate: day(5),
      maxRows: 500,
      limit: 5,
      exportPages: true,
    },
    { ...ctx, google: { ...ctx.google, fetch: capture } },
  )
  const { aiPages, previousPages, webPages, missingWeb, missingDays, capped } =
    r.data.coverageDetails
  const urls = new Set([...sets[0].keys(), ...sets[1].keys()])
  const exported = r.data.pageEvidence
  const exactExport =
    !r.data.pageExport.nextCursor &&
    exported.length === urls.size &&
    exported.every((row) => {
      if (!urls.delete(row.page)) return false
      const prior = sets[0].get(row.page)
      const current = sets[1].get(row.page)
      return (
        row.aiClicks === (current?.[0] ?? null) &&
        row.aiImpressions === (current?.[1] ?? null) &&
        row.previousAiClicks === (prior?.[0] ?? null) &&
        row.previousAiImpressions === (prior?.[1] ?? null) &&
        row.periodStatus ===
          (prior ? (current ? 'matched' : 'previous-only') : 'current-only')
      )
    })
  const result = {
    exportedPages: exported.length,
    exportComplete: !r.data.pageExport.nextCursor,
    exactExport,
    aiPages,
    previousPages,
    webPages,
    missingWeb,
    missingDays,
    capped,
    missingSources: r.data.failedSources.length,
    hasImpressions: r.data.totals.ai.impressions > 0,
    hasClicks: r.data.totals.ai.clicks > 0,
    aggregateChange: r.data.totals.aiClicksChangePct != null,
  }
  if (
    !result.exportComplete ||
    position ||
    ambiguous ||
    Object.values(capped).some(Boolean) ||
    result.missingSources ||
    missingDays !== 0 ||
    !r.data.matchedPages ||
    missingWeb
  )
    return { ...result, status: 'incomplete' }
  const paths = [...sets[0].keys()].filter((path) => sets[1].has(path))
  const m = r.data.matchedPages
  const exact =
    paths.length === m.pages &&
    [m.previous, m.current].every((metrics, i) =>
      ['clicks', 'impressions'].every(
        (key, j) =>
          paths.reduce((n, path) => n + sets[i].get(path)[j], 0) ===
          metrics[key],
      ),
    )
  const different = paths.length !== aiPages || paths.length !== previousPages
  return {
    ...result,
    matched: paths.length,
    status:
      exact && exactExport && !(different && result.aggregateChange)
        ? 'ok'
        : 'failed',
  }
}
if (import.meta.main) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-gsc-ai-'))
  try {
    const store = new LocalStore(dir)
    const r = await verifyAiPages(process.env.GSC_SITE, {
      store,
      google: { store },
    })
    console.log(JSON.stringify(r))
    process.exitCode = r.status === 'ok' ? 0 : r.status === 'incomplete' ? 2 : 1
  } catch {
    console.error(
      'Unable to verify AI page rows. Check read access, property and availability.',
    )
    process.exitCode = 1
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
