// Opt-in Bing Webmaster smoke test. No site identifiers or search terms in output.
import { runReport } from '../dist/index.js'

const { BING_SITE: siteUrl, BING_WEBMASTER_API_KEY: key } = process.env
if (!siteUrl || !key)
  throw Error('Set BING_SITE and BING_WEBMASTER_API_KEY for the verified site.')
const ctx = {
  env: { BING_WEBMASTER_API_KEY: key },
  fetch: async (input, init) => {
    const u = new URL(input)
    if (
      init.method !== 'GET' ||
      u.origin !== 'https://ssl.bing.com' ||
      !u.pathname.startsWith('/webmaster/api.svc/json/Get')
    )
      throw Error('Unexpected endpoint')
    const response = await fetch(u, { ...init, redirect: 'error' })
    if (!response.ok) console.log({ status: response.status })
    return response
  },
}
for (const [id, params] of [
  [
    'bing.keywords',
    {
      keywords: ['seo audit'],
      country: 'us',
      language: 'en-US',
      related: true,
      limit: 10,
    },
  ],
  ['bing.overview', { siteUrl, maxRows: 10 }],
  ['bing.index-check', { siteUrl, urls: [siteUrl] }],
]) {
  if (process.env.BING_INDEX_ONLY === '1' && id !== 'bing.index-check') continue
  try {
    const { coverage, data } = await runReport(id, params, ctx)
    const rows = Object.fromEntries(
      Object.entries(data)
        .filter(([, value]) => Array.isArray(value))
        .map(([k, v]) => [k, v.length]),
    )
    console.log({
      id,
      coverage: coverage.status,
      rows,
      ...(id === 'bing.keywords'
        ? {
            weeks: data.keywords?.[0]?.last12Weeks?.length ?? 0,
            related: data.keywords?.[0]?.related?.length ?? 0,
          }
        : {}),
    })
    if (coverage.status === 'unavailable' || rows.failures) process.exitCode = 1
  } catch (err) {
    console.error(id, err.code ?? 'UNEXPECTED')
    process.exitCode = 1
  }
}
