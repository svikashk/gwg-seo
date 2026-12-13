import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { GoogleAuth, OAuth2Client } from 'google-auth-library'
import { coverageGaps, GwgError, integer, report } from './model.js'
import { LocalStore } from './store.js'

const scopes = [
  'https://www.googleapis.com/auth/webmasters.readonly',
  'https://www.googleapis.com/auth/analytics.readonly',
]
type GoogleLogin = {
  clientId: string
  clientSecret: string
  refreshToken: string
}
export type GoogleContext = {
  store?: LocalStore
  accessToken?: string
  fetch?: typeof globalThis.fetch
}
async function token(context: GoogleContext) {
  const provided = context.accessToken ?? process.env.GWG_GOOGLE_ACCESS_TOKEN
  if (provided) return provided
  const saved = await (context.store ?? new LocalStore()).read<GoogleLogin>(
    'google-auth',
  )
  try {
    if (saved) {
      const client = new OAuth2Client({
        clientId: saved.clientId,
        clientSecret: saved.clientSecret,
        transporterOptions: { timeout: 30000, retry: false },
      })
      client.setCredentials({ refresh_token: saved.refreshToken })
      const result = await client.getAccessToken()
      if (result.token) return result.token
    }
    const file = process.env.GOOGLE_APPLICATION_CREDENTIALS
    if (file) {
      if ((await stat(file)).size > 64000) throw new Error('size')
      const credentials = JSON.parse(await readFile(file, 'utf8'))
      if (credentials.type !== 'service_account')
        throw new GwgError(
          'CREDENTIAL_TYPE',
          'GOOGLE_APPLICATION_CREDENTIALS must point to a service-account JSON file.',
        )
      const auth = new GoogleAuth({
        credentials,
        scopes,
        clientOptions: { transporterOptions: { timeout: 30000, retry: false } },
      })
      const result = await auth.getAccessToken()
      if (result) return result
    }
  } catch (error) {
    if (error instanceof GwgError) throw error
    throw new GwgError(
      'GOOGLE_AUTH',
      'Google authentication failed. Reconnect or check service-account access.',
    )
  }
  throw new GwgError(
    'GOOGLE_AUTH',
    'Run gwg-seo auth login with your Google Desktop OAuth client, set GOOGLE_APPLICATION_CREDENTIALS, or supply GWG_GOOGLE_ACCESS_TOKEN.',
  )
}
async function googleJson(
  url: string,
  body: unknown,
  context: GoogleContext,
): Promise<Record<string, unknown>> {
  const accessToken = await token(context)
  const response = await (context.fetch ?? globalThis.fetch)(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw Object.assign(
      new GwgError(
        'GOOGLE_API',
        `Google returned HTTP ${response.status}. Check API enablement, property access, quotas, and date ranges.`,
      ),
      { status: response.status },
    )
  }
  if (!response.body)
    throw new GwgError('GOOGLE_RESPONSE', 'Google returned an empty response.')
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > 4_000_000) {
        await reader.cancel()
        throw new GwgError(
          'GOOGLE_LIMIT',
          'Google response exceeded 4 MB. Request fewer rows.',
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error()
    return data as Record<string, unknown>
  } catch {
    throw new GwgError('GOOGLE_RESPONSE', 'Google returned invalid JSON.')
  }
}
export async function loginGoogle(options: {
  clientId: string
  clientSecret: string
  store?: LocalStore
  onUrl: (url: string) => void
  timeoutMs?: number
}) {
  if (
    !options.clientId.endsWith('.apps.googleusercontent.com') ||
    !options.clientSecret
  )
    throw new GwgError(
      'OAUTH_CLIENT',
      'Provide a Google Desktop OAuth client ID and secret.',
    )
  const state = randomBytes(32).toString('hex'),
    verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  let callback: (code: string) => void = () => {},
    rejectCallback: (error: Error) => void = () => {}
  const server = createServer((req, res) => {
    let incoming: URL
    try {
      incoming = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(400).end()
      return
    }
    if (incoming.pathname !== '/callback') {
      res.writeHead(404).end()
      return
    }
    const returned = incoming.searchParams.get('state') ?? ''
    if (
      !/^[a-f0-9]{64}$/.test(returned) ||
      !timingSafeEqual(Buffer.from(returned), Buffer.from(state))
    ) {
      res.writeHead(400).end('Invalid state.')
      return
    }
    const code = incoming.searchParams.get('code')
    if (!code) {
      res.writeHead(400).end('Authorization was not completed.')
      rejectCallback(
        new GwgError('OAUTH_DENIED', 'Google authorization was not completed.'),
      )
      return
    }
    res
      .writeHead(200, {
        'Content-Type': 'text/plain',
        'Cache-Control': 'no-store',
      })
      .end('Authorization received. Return to the terminal.')
    callback(code)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new GwgError(
        'OAUTH_LISTENER',
        'Could not start the loopback listener.',
      )
    const redirectUri = `http://127.0.0.1:${address.port}/callback`
    const client = new OAuth2Client({
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      redirectUri,
      transporterOptions: { timeout: 30000, retry: false },
    })
    const waiting = new Promise<string>((resolve, reject) => {
      callback = resolve
      rejectCallback = reject
      timer = setTimeout(
        () => reject(new GwgError('OAUTH_TIMEOUT', 'Google login timed out.')),
        options.timeoutMs ?? 180000,
      )
    })
    options.onUrl(
      client.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent',
        scope: scopes,
        state,
        code_challenge: challenge,
        code_challenge_method:
          'S256' as import('google-auth-library').CodeChallengeMethod,
      }),
    )
    const code = await waiting
    const { tokens } = await client.getToken({
      code,
      codeVerifier: verifier,
      redirect_uri: redirectUri,
    })
    if (!tokens.refresh_token)
      throw new GwgError(
        'OAUTH_REFRESH',
        'Google did not return a refresh token. Revoke prior app access and reconnect.',
      )
    await (options.store ?? new LocalStore()).write('google-auth', {
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      refreshToken: tokens.refresh_token,
    })
    return {
      connected: true,
      requestedScopes: scopes,
      grantedScopes: tokens.scope?.split(' ') ?? [],
    }
  } catch (error) {
    if (error instanceof GwgError) throw error
    throw new GwgError(
      'OAUTH_FAILED',
      'Unable to complete Google login. Check the Desktop client configuration.',
    )
  } finally {
    clearTimeout(timer)
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
export function dateRange(startDate: string, endDate: string) {
  for (const day of [startDate, endDate])
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day
    )
      throw new GwgError(
        'INVALID_DATE',
        'Use real calendar dates in YYYY-MM-DD format.',
      )
  if (startDate > endDate)
    throw new GwgError(
      'INVALID_DATE',
      'startDate must be on or before endDate.',
    )
  return { startDate, endDate }
}
export type SearchRow = {
  keys: string[]
  clicks: number
  impressions: number
  ctr: number
  position: number
}
export type SearchOptions = {
  site: string
  startDate: string
  endDate: string
  dimensions?: ('query' | 'page' | 'date' | 'country' | 'device')[]
  maxRows?: number
  searchType?: 'web' | 'image' | 'video' | 'news'
  filters?: SearchFilter[]
  dataState?: 'final' | 'all'
}
export type SearchFilter = {
  dimension: 'query' | 'page' | 'country' | 'device'
  operator:
    | 'equals'
    | 'notEquals'
    | 'contains'
    | 'notContains'
    | 'includingRegex'
    | 'excludingRegex'
  expression: string
}
function validateFilterBounds(filters?: { expression: string }[]) {
  if (
    (filters?.length ?? 0) > 10 ||
    filters?.some(
      (filter) =>
        typeof filter?.expression !== 'string' ||
        filter.expression.length > 4096,
    )
  )
    throw new GwgError(
      'INVALID_FILTERS',
      'Use up to 10 Search Console filters with at most 4096 characters per expression.',
    )
}
export async function searchConsole(
  options: SearchOptions,
  context: GoogleContext = {},
) {
  dateRange(options.startDate, options.endDate)
  if (
    !options.site.startsWith('sc-domain:') &&
    !/^https?:\/\//.test(options.site)
  )
    throw new GwgError(
      'INVALID_PROPERTY',
      'Use a Search Console URL-prefix property or sc-domain:example.com.',
    )
  const maxRows = integer(options.maxRows, 1000, 10000, 'maxRows'),
    dimensions = options.dimensions ?? ['query', 'page']
  if (
    dimensions.length < 1 ||
    dimensions.length > 5 ||
    new Set(dimensions).size !== dimensions.length ||
    dimensions.some(
      (d) => !['query', 'page', 'date', 'country', 'device'].includes(d),
    )
  )
    throw new GwgError(
      'INVALID_DIMENSIONS',
      'Choose unique query, page, date, country, or device dimensions.',
    )
  validateFilterBounds(options.filters)
  const seen = new Set<string>()
  const repeated = new Set<string>()
  const rows: SearchRow[] = [],
    reasons: string[] = [],
    notes = [
      'Search Console returns top rows and can omit anonymized queries. This is not an exhaustive search log.',
      'Dates use the Search Console reporting calendar; recent dates can be incomplete.',
    ]
  let requests = 0
  while (rows.length < maxRows) {
    const requested = Math.min(1000, maxRows - rows.length)
    const data = await googleJson(
      `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(options.site)}/searchAnalytics/query`,
      {
        startDate: options.startDate,
        endDate: options.endDate,
        dimensions,
        type: options.searchType ?? 'web',
        dataState: options.dataState ?? 'final',
        ...(options.filters?.length
          ? {
              dimensionFilterGroups: [
                {
                  groupType: 'and',
                  filters: options.filters.map((f) => ({
                    dimension: f.dimension,
                    operator: f.operator,
                    expression: f.expression,
                  })),
                },
              ],
            }
          : {}),
        rowLimit: requested,
        startRow: rows.length,
      },
      context,
    )
    requests++
    if (data.rows !== undefined && !Array.isArray(data.rows))
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Search Console rows were not an array.',
      )
    const page = (data.rows ?? []) as unknown[]
    if (page.length > requested)
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Google returned more rows than requested.',
      )
    for (const row of page) {
      const r = row as SearchRow
      if (
        !r ||
        !Array.isArray(r.keys) ||
        r.keys.length !== dimensions.length ||
        r.keys.some((k) => typeof k !== 'string' || k.length > 4096) ||
        ![r.clicks, r.impressions, r.ctr, r.position].every(
          (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
        ) ||
        r.ctr > 1
      )
        throw new GwgError(
          'GOOGLE_RESPONSE',
          'Search Console returned a malformed row.',
        )
      // A shift in the provider's top rows between pages can repeat a
      // dimension tuple. Do not silently count it twice or select one value.
      const key = JSON.stringify(r.keys)
      if (seen.has(key)) repeated.add(key)
      seen.add(key)
      rows.push({
        keys: r.keys,
        clicks: r.clicks,
        impressions: r.impressions,
        ctr: r.ctr,
        position: r.position,
      })
    }
    if (page.length < requested) break
  }
  // Page offsets above must count every returned row, including duplicates.
  const deduped = repeated.size
    ? rows.filter((r) => !repeated.has(JSON.stringify(r.keys)))
    : rows
  if (repeated.size) {
    const scope = dimensions.join(' x ')
    const daily =
      scope === 'date'
        ? 'Repeated, invalid or out-of-range dates can hide gaps in a comparison. '
        : ''
    reasons.push(
      daily +
        `Search Console returned repeated ${scope} keys. Excluded all ${rows.length - deduped.length} affected rows. Retry with a shorter date range before combining counts.`,
    )
  }
  const unique = deduped.filter((r) => r.keys.every((k) => k.trim()))
  if (unique.length < deduped.length)
    reasons.push(
      `Excluded ${deduped.length - unique.length} Search Console rows with blank dimension keys. Check query and page coverage before comparing groups.`,
    )
  if (!rows.length)
    reasons.push('No Search Console rows were returned for this request.')
  if (options.dataState === 'all')
    reasons.push('This request includes preliminary data that can change.')
  if (rows.length === maxRows)
    reasons.push('Row limit reached; additional rows may exist.')
  return report(
    'google.search',
    {
      site: options.site,
      startDate: options.startDate,
      endDate: options.endDate,
      dimensions,
      searchType: options.searchType ?? 'web',
      filters: options.filters ?? [],
      requests,
      rows: unique,
      excludedRows: rows.length - unique.length,
      atRowLimit: rows.length === maxRows,
    },
    reasons,
    [],
    notes,
  )
}
/** Earliest date Search Console serves generative AI feature data (Google, Dec 2026). */
export const GENERATIVE_AI_START = '2026-05-18'
export type AiSearchRow = {
  keys: string[]
  clicks: number
  impressions: number
  ctr: number
}
/**
 * Search Analytics rows for generative AI features only (AI Overviews and AI
 * Mode combined, or Discover's AI features), via `scope: "generativeAi"`.
 * Google returns clicks, impressions and CTR for page, date, country and
 * device; no query dimension and no average position.
 */
export async function searchConsoleAi(
  options: {
    site: string
    startDate: string
    endDate: string
    dimensions: ('page' | 'date' | 'country' | 'device')[]
    maxRows?: number
    searchType?: 'web' | 'discover'
  },
  context: GoogleContext = {},
) {
  dateRange(options.startDate, options.endDate)
  if (
    !options.site.startsWith('sc-domain:') &&
    !/^https?:\/\//.test(options.site)
  )
    throw new GwgError(
      'INVALID_PROPERTY',
      'Use a Search Console URL-prefix property or sc-domain:example.com.',
    )
  const dims = options.dimensions
  if (
    dims.length < 1 ||
    dims.length > 4 ||
    new Set(dims).size !== dims.length ||
    dims.some((d) => !['page', 'date', 'country', 'device'].includes(d))
  )
    throw new GwgError(
      'INVALID_DIMENSIONS',
      'Generative AI data supports page, date, country, or device dimensions (no query).',
    )
  const maxRows = integer(options.maxRows, 1000, 10000, 'maxRows')
  const rows: AiSearchRow[] = []
  let requests = 0
  while (rows.length < maxRows) {
    const requested = Math.min(1000, maxRows - rows.length)
    const data = await googleJson(
      `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(options.site)}/searchAnalytics/query`,
      {
        startDate: options.startDate,
        endDate: options.endDate,
        dimensions: dims,
        type: options.searchType ?? 'web',
        scope: 'generativeAi',
        dataState: 'final',
        rowLimit: requested,
        startRow: rows.length,
      },
      context,
    )
    requests++
    if (data.rows !== undefined && !Array.isArray(data.rows))
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Search Console rows were not an array.',
      )
    const page = (data.rows ?? []) as unknown[]
    if (page.length > requested)
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Google returned more rows than requested.',
      )
    for (const row of page) {
      const r = row as AiSearchRow
      if (
        !r ||
        !Array.isArray(r.keys) ||
        r.keys.length !== dims.length ||
        r.keys.some((k) => typeof k !== 'string' || k.length > 4096) ||
        ![r.clicks, r.impressions, r.ctr].every(
          (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
        )
      )
        throw new GwgError(
          'GOOGLE_RESPONSE',
          'Search Console returned a malformed generative AI row.',
        )
      rows.push({
        keys: r.keys,
        clicks: r.clicks,
        impressions: r.impressions,
        ctr: r.ctr,
      })
    }
    if (page.length < requested) break
  }
  return { rows, requests, truncated: rows.length === maxRows }
}

export async function googleSites(context: GoogleContext = {}) {
  const data = await googleJson(
    'https://www.googleapis.com/webmasters/v3/sites',
    undefined,
    context,
  )
  if (data.siteEntry !== undefined && !Array.isArray(data.siteEntry))
    throw new GwgError(
      'GOOGLE_RESPONSE',
      'Search Console returned an invalid property list.',
    )
  const entries = Array.isArray(data.siteEntry) ? data.siteEntry : []
  const sites = entries.slice(0, 1000)
  if (
    sites.some(
      (s) =>
        !s ||
        typeof s.siteUrl !== 'string' ||
        !s.siteUrl.trim() ||
        s.siteUrl.length > 4096,
    )
  )
    throw new GwgError(
      'GOOGLE_RESPONSE',
      'A Search Console entry had no usable property identifier.',
    )
  const truncated = entries.length > sites.length
  const unverified = sites.filter(
    (s) => s.permissionLevel === 'siteUnverifiedUser',
  ).length
  const unknown = sites.filter(
    (s) =>
      ![
        'siteOwner',
        'siteFullUser',
        'siteRestrictedUser',
        'siteUnverifiedUser',
      ].includes(s.permissionLevel),
  ).length
  return report(
    'google.sites',
    { sites, truncated, unverified, unknownPermissions: unknown },
    [
      ...(truncated ? ['Site list capped at 1000.'] : []),
      ...(unverified
        ? [
            'Some entries are unverified. Listing them does not grant performance access.',
          ]
        : []),
      ...(unknown
        ? [
            'Some permission levels were absent or unfamiliar. Verify access before relying on those entries.',
          ]
        : []),
    ],
  )
}
export type AnalyticsOptions = {
  property: string
  startDate: string
  endDate: string
  maxRows?: number
}
export async function analytics(
  options: AnalyticsOptions,
  context: GoogleContext = {},
) {
  dateRange(options.startDate, options.endDate)
  if (!/^\d{1,20}$/.test(options.property))
    throw new GwgError('INVALID_PROPERTY', 'Use the numeric GA4 property ID.')
  const maxRows = integer(options.maxRows, 1000, 10000, 'maxRows')
  const dimensions = ['landingPagePlusQueryString']
  const metrics = ['sessions', 'engagedSessions', 'keyEvents']
  const data = await googleJson(
    `https://analyticsdata.googleapis.com/v1beta/properties/${options.property}:runReport`,
    {
      dateRanges: [dateRange(options.startDate, options.endDate)],
      dimensions: dimensions.map((name) => ({ name })),
      metrics: metrics.map((name) => ({ name })),
      dimensionFilter: {
        filter: {
          fieldName: 'sessionDefaultChannelGroup',
          stringFilter: { matchType: 'EXACT', value: 'Organic Search' },
        },
      },
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit: maxRows,
    },
    context,
  )
  const checked = validateAnalyticsRows(data, dimensions, metrics, maxRows)
  for (const row of checked.rows) {
    if (metrics.some((m) => Number(row[m]) < 0))
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Analytics returned negative organic landing page metrics. Check the property and retry.',
      )
  }
  // Preserve the v1 raw rows (including decimal key-event strings).
  const rows = Array.isArray(data.rows) ? data.rows : []
  const reasons: string[] = []
  if (!rows.length)
    reasons.push('No organic landing page rows were returned for this request.')
  if (!checked.rowCountKnown)
    reasons.push('GA4 did not return a reliable total row count.')
  const notes = [
    'Organic Search landing pages only. Analytics attribution and Search Console clicks measure different events.',
  ]
  if (typeof data.rowCount === 'number' && data.rowCount > rows.length)
    reasons.push('More rows exist than were retrieved.')
  const metadata = data.metadata as Record<string, unknown> | undefined
  if (metadata?.subjectToThresholding)
    reasons.push('GA4 may withhold rows due to privacy thresholds.')
  if (
    metadata?.dataLossFromOtherRow ||
    checked.rows.some((row) => row.landingPagePlusQueryString === '(other)')
  )
    reasons.push('GA4 grouped high-cardinality values under (other).')
  if (
    Array.isArray(metadata?.samplingMetadatas) &&
    metadata.samplingMetadatas.length
  )
    reasons.push('GA4 returned sampled results.')
  return report(
    'google.analytics',
    {
      property: options.property,
      ...dateRange(options.startDate, options.endDate),
      dimensionHeaders: data.dimensionHeaders,
      metricHeaders: data.metricHeaders,
      rows,
      totalRows: data.rowCount,
      metadata: data.metadata,
    },
    reasons,
    [],
    notes,
  )
}
export function searchOpportunities(
  input: Awaited<ReturnType<typeof searchConsole>>,
  minImpressions = 100,
) {
  integer(minImpressions, 100, 1000000000, 'minImpressions')
  const rows = input.data.rows
    .filter(
      (r) =>
        r.impressions >= minImpressions && r.position >= 4 && r.position <= 20,
    )
    .sort((a, b) => b.impressions - a.impressions)
  return report(
    'search.opportunities',
    {
      site: input.data.site,
      startDate: input.data.startDate,
      endDate: input.data.endDate,
      dimensions: input.data.dimensions,
      criteria: { minImpressions, averagePosition: [4, 20] },
      rows,
    },
    coverageGaps(input.coverage),
    [],
    [
      ...(input.coverage.notes ?? []),
      'This is a prioritization heuristic, not a forecast. Average position can hide variation across queries, countries, and devices.',
    ],
  )
}
export type Ga4Request = {
  dateRanges: { startDate: string; endDate: string }[]
  dimensions: { name: string }[]
  metrics: { name: string }[]
  dimensionFilter?: unknown
  orderBys?: unknown[]
  limit: number
}
/** Run a bounded GA4 Data API report and return validated header/value rows. */
export async function ga4Rows(
  property: string,
  request: Ga4Request,
  context: GoogleContext = {},
) {
  if (!/^\d{1,20}$/.test(property))
    throw new GwgError('INVALID_PROPERTY', 'Use the numeric GA4 property ID.')
  for (const r of request.dateRanges) dateRange(r.startDate, r.endDate)
  const limit = integer(request.limit, 1000, 10000, 'maxRows')
  const data = await googleJson(
    `https://analyticsdata.googleapis.com/v1beta/properties/${property}:runReport`,
    { ...request, limit },
    context,
  )
  return validateAnalyticsRows(
    data,
    request.dimensions.map((d) => d.name),
    request.metrics.map((m) => m.name),
    limit,
  )
}

// Both the raw landing page export and derived reports need the same
// protections against provider header changes, duplicates and malformed data.
function validateAnalyticsRows(
  data: Record<string, unknown>,
  dims: string[],
  mets: string[],
  limit: number,
) {
  if (data.rows !== undefined && !Array.isArray(data.rows))
    throw new GwgError('GOOGLE_RESPONSE', 'Analytics rows were not an array.')
  const input = (data.rows ?? []) as unknown[]
  if (input.length > limit)
    throw new GwgError(
      'GOOGLE_RESPONSE',
      'Analytics returned more rows than requested.',
    )
  for (const [headers, names] of [
    [data.dimensionHeaders, dims],
    [data.metricHeaders, mets],
  ] as const) {
    if (
      headers !== undefined &&
      (!Array.isArray(headers) ||
        headers.length !== names.length ||
        headers.some((h, i) => h?.name !== names[i]))
    )
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Analytics returned different headers than requested. Check the property and retry.',
      )
  }
  const rowCountKnown = data.rowCount !== undefined
  if (
    rowCountKnown &&
    (typeof data.rowCount !== 'number' ||
      !Number.isSafeInteger(data.rowCount) ||
      data.rowCount < input.length)
  )
    throw new GwgError(
      'GOOGLE_RESPONSE',
      'Analytics returned an inconsistent total row count.',
    )
  const metadata = data.metadata as Record<string, unknown> | undefined
  if (
    metadata !== undefined &&
    (!metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata) ||
      ['subjectToThresholding', 'dataLossFromOtherRow'].some(
        (key) =>
          metadata[key] !== undefined && typeof metadata[key] !== 'boolean',
      ) ||
      (metadata.samplingMetadatas !== undefined &&
        !Array.isArray(metadata.samplingMetadatas)))
  )
    throw new GwgError(
      'GOOGLE_RESPONSE',
      'Analytics returned invalid coverage metadata.',
    )
  const seen = new Set<string>()
  const rows = input.map((raw) => {
    const r = raw as {
      dimensionValues?: { value?: string }[]
      metricValues?: { value?: string }[]
    }
    if (
      !r ||
      !Array.isArray(r.dimensionValues) ||
      r.dimensionValues.length !== dims.length ||
      !Array.isArray(r.metricValues) ||
      r.metricValues.length !== mets.length
    )
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Analytics returned an incomplete row. Check the requested dimensions and metrics.',
      )
    const out: Record<string, string | number> = {}
    dims.forEach((d, i) => {
      const v = r.dimensionValues?.[i]?.value
      if (typeof v !== 'string')
        throw new GwgError(
          'GOOGLE_RESPONSE',
          'Analytics returned a missing dimension value.',
        )
      if (v.length > 4096)
        throw new GwgError(
          'GOOGLE_RESPONSE',
          'Analytics returned an oversized dimension. Narrow the request.',
        )
      out[d] = v
    })
    const key = JSON.stringify(dims.map((d) => out[d]))
    if (seen.has(key))
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Analytics returned duplicate dimension rows. Retry before combining counts.',
      )
    seen.add(key)
    mets.forEach((m, i) => {
      const v = r.metricValues?.[i]?.value
      if (
        typeof v !== 'string' ||
        v.length > 128 ||
        !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v) ||
        !Number.isFinite(Number(v))
      )
        throw new GwgError(
          'GOOGLE_RESPONSE',
          'Analytics returned an invalid metric value.',
        )
      out[m] = Number(v)
    })
    return out
  })
  return {
    rows,
    ...(metadata ? { metadata } : {}),
    rowCountKnown,
    // Preserve the v1 numeric field. Without rowCount it is only a lower bound.
    totalRows: typeof data.rowCount === 'number' ? data.rowCount : rows.length,
  }
}

export function ga4Limitations(
  result: Awaited<ReturnType<typeof ga4Rows>>,
): string[] {
  const reasons: string[] = []
  const { rows, rowCountKnown, totalRows, metadata } = result
  if (!rowCountKnown)
    reasons.push(
      'GA4 omitted its row count. Only returned rows are known. Retry before comparing totals.',
    )
  if (totalRows > rows.length)
    reasons.push(
      `Only ${rows.length} of ${totalRows} rows were returned. Totals cover these rows only. Increase the limit or shorten the date range.`,
    )
  if (metadata?.subjectToThresholding)
    reasons.push(
      'GA4 marked this report as subject to thresholding. Some rows may be withheld.',
    )
  if (
    Array.isArray(metadata?.samplingMetadatas) &&
    metadata.samplingMetadatas.length
  )
    reasons.push(
      'GA4 returned sampling metadata. Check coverage before interpreting counts.',
    )
  if (
    metadata?.dataLossFromOtherRow ||
    rows.some((r) => Object.values(r).includes('(other)'))
  )
    reasons.push(
      'GA4 grouped some dimension values under (other). Specific events, pages or sources may be hidden.',
    )
  return reasons
}
export type UrlInspection = {
  url: string
  verdict: string
  coverageState: string
  indexingState: string
  robotsTxtState: string
  pageFetchState: string
  lastCrawlTime: string
  googleCanonical: string
  userCanonical: string
  crawledAs: string
  sitemaps: string[]
  referringUrls: string[]
}
/** Google URL Inspection API: index status as Google last recorded it. */
export async function inspectUrl(
  site: string,
  url: string,
  context: GoogleContext = {},
): Promise<UrlInspection> {
  const data = await googleJson(
    'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',
    { inspectionUrl: url, siteUrl: site },
    context,
  )
  const result = (data.inspectionResult ?? {}) as {
    indexStatusResult?: Record<string, unknown>
  }
  const s = result.indexStatusResult ?? {}
  const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 4096) : '')
  const list = (v: unknown) =>
    Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 20) : []
  return {
    url,
    verdict: str(s.verdict),
    coverageState: str(s.coverageState),
    indexingState: str(s.indexingState),
    robotsTxtState: str(s.robotsTxtState),
    pageFetchState: str(s.pageFetchState),
    lastCrawlTime: str(s.lastCrawlTime),
    googleCanonical: str(s.googleCanonical),
    userCanonical: str(s.userCanonical),
    crawledAs: str(s.crawlingUserAgent),
    sitemaps: list(s.sitemap),
    referringUrls: list(s.referringUrls),
  }
}

/** HTTP status Google answered with, when an error came from a Google API call. */
export function googleErrorStatus(error: unknown): number | undefined {
  if (!(error instanceof GwgError) || error.code !== 'GOOGLE_API')
    return undefined
  const status = (error as GwgError & { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

/** Earliest date Search Console serves the brandedClassification dimension. */
export const BRANDED_CLASSIFICATION_START = '2026-02-21'

export type AnalyticsDimension =
  | 'query'
  | 'page'
  | 'date'
  | 'country'
  | 'device'
  | 'searchAppearance'
  | 'hour'
  | 'brandedClassification'
export type AnalyticsSearchType =
  | 'web'
  | 'image'
  | 'video'
  | 'news'
  | 'discover'
  | 'googleNews'
  | 'webMultimodal'
export type AnalyticsFilter = {
  dimension:
    | 'query'
    | 'page'
    | 'country'
    | 'device'
    | 'searchAppearance'
    | 'brandedClassification'
  operator: SearchFilter['operator']
  expression: string
}
/** A Search Analytics row; position is null where Google omits it (Discover, Google News). */
export type AnalyticsRow = {
  keys: string[]
  clicks: number
  impressions: number
  ctr: number
  position: number | null
}
const ANALYTICS_DIMENSIONS: AnalyticsDimension[] = [
  'query',
  'page',
  'date',
  'country',
  'device',
  'searchAppearance',
  'hour',
  'brandedClassification',
]
const ANALYTICS_TYPES: AnalyticsSearchType[] = [
  'web',
  'image',
  'video',
  'news',
  'discover',
  'googleNews',
  'webMultimodal',
]

/**
 * Search Analytics rows for any search type, dimension set and data state,
 * including searchAppearance, hour and brandedClassification. Unlike
 * searchConsole, rows without a position (Discover, Google News) are accepted
 * and returned with position null.
 */
export async function searchAnalytics(
  options: {
    site: string
    startDate: string
    endDate: string
    dimensions: AnalyticsDimension[]
    searchType?: AnalyticsSearchType
    dataState?: 'final' | 'all' | 'hourly_all'
    filters?: AnalyticsFilter[]
    maxRows?: number
  },
  context: GoogleContext = {},
) {
  dateRange(options.startDate, options.endDate)
  if (
    !options.site.startsWith('sc-domain:') &&
    !/^https?:\/\//.test(options.site)
  )
    throw new GwgError(
      'INVALID_PROPERTY',
      'Use a Search Console URL-prefix property or sc-domain:example.com.',
    )
  const dims = options.dimensions
  if (
    dims.length > 5 ||
    new Set(dims).size !== dims.length ||
    dims.some((d) => !ANALYTICS_DIMENSIONS.includes(d))
  )
    throw new GwgError(
      'INVALID_DIMENSIONS',
      'Choose up to five unique Search Analytics dimensions.',
    )
  if (dims.includes('searchAppearance') && dims.length > 1)
    throw new GwgError(
      'INVALID_DIMENSIONS',
      'Google only groups by searchAppearance on its own; filter by an appearance to break it down by page.',
    )
  const dataState = options.dataState ?? 'final'
  if (dims.includes('hour') && dataState !== 'hourly_all')
    throw new GwgError(
      'INVALID_DIMENSIONS',
      'The hour dimension needs dataState hourly_all.',
    )
  const searchType = options.searchType ?? 'web'
  if (!ANALYTICS_TYPES.includes(searchType))
    throw new GwgError('INVALID_INPUT', 'Unknown Search Analytics type.')
  const maxRows = integer(options.maxRows, 1000, 25000, 'maxRows')
  validateFilterBounds(options.filters)
  const rows: AnalyticsRow[] = []
  let requests = 0
  while (rows.length < maxRows) {
    const requested = Math.min(1000, maxRows - rows.length)
    const data = await googleJson(
      `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(options.site)}/searchAnalytics/query`,
      {
        startDate: options.startDate,
        endDate: options.endDate,
        dimensions: dims,
        type: searchType,
        dataState,
        ...(options.filters?.length
          ? {
              dimensionFilterGroups: [
                {
                  groupType: 'and',
                  filters: options.filters.map((f) => ({
                    dimension: f.dimension,
                    operator: f.operator,
                    expression: f.expression,
                  })),
                },
              ],
            }
          : {}),
        rowLimit: requested,
        startRow: rows.length,
      },
      context,
    )
    requests++
    if (data.rows !== undefined && !Array.isArray(data.rows))
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Search Console rows were not an array.',
      )
    const page = (data.rows ?? []) as unknown[]
    if (page.length > requested)
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Google returned more rows than requested.',
      )
    for (const row of page) {
      const r = row as Partial<AnalyticsRow> | null
      const keys = r?.keys ?? (dims.length ? undefined : [])
      const okNumber = (v: unknown) =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0
      if (
        !r ||
        !Array.isArray(keys) ||
        keys.length !== dims.length ||
        keys.some((k) => typeof k !== 'string' || k.length > 4096) ||
        ![r.clicks, r.impressions, r.ctr].every(okNumber) ||
        (r.position !== undefined &&
          r.position !== null &&
          !okNumber(r.position))
      )
        throw new GwgError(
          'GOOGLE_RESPONSE',
          'Search Console returned a malformed row.',
        )
      rows.push({
        keys,
        clicks: r.clicks as number,
        impressions: r.impressions as number,
        ctr: r.ctr as number,
        position: typeof r.position === 'number' ? r.position : null,
      })
    }
    if (page.length < requested) break
  }
  return { rows, requests, truncated: rows.length === maxRows }
}

export type SubmittedSitemap = {
  path: string
  lastSubmitted: string | null
  lastDownloaded: string | null
  isPending: boolean
  isSitemapsIndex: boolean
  type: string
  warnings: number | null
  errors: number | null
  contents: { type: string; submitted: number | null }[]
}
/**
 * Search Console Sitemaps API: sitemaps submitted for a property. Google no
 * longer fills the indexed count, so only submitted counts are returned.
 */
export async function searchConsoleSitemaps(
  site: string,
  context: GoogleContext = {},
): Promise<SubmittedSitemap[]> {
  if (!site.startsWith('sc-domain:') && !/^https?:\/\//.test(site))
    throw new GwgError(
      'INVALID_PROPERTY',
      'Use a Search Console URL-prefix property or sc-domain:example.com.',
    )
  const data = await googleJson(
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(site)}/sitemaps`,
    undefined,
    context,
  )
  if (data.sitemap !== undefined && !Array.isArray(data.sitemap))
    throw new GwgError(
      'GOOGLE_RESPONSE',
      'Search Console sitemaps were not an array.',
    )
  const str = (v: unknown) =>
    typeof v === 'string' && v ? v.slice(0, 4096) : null
  const count = (v: unknown) => {
    if (
      typeof v !== 'number' &&
      !(typeof v === 'string' && /^[0-9]+$/.test(v.trim()))
    )
      return null
    const n = Number(v)
    return Number.isSafeInteger(n) && n >= 0 ? n : null
  }
  // googleJson bounds the response at 4 MB. Apply display limits only after totals.
  const out: SubmittedSitemap[] = []
  for (const raw of (data.sitemap ?? []) as unknown[]) {
    const s = raw as Record<string, unknown> | null
    if (
      !s ||
      typeof s !== 'object' ||
      typeof s.path !== 'string' ||
      !s.path.trim() ||
      s.path.length > 4096
    )
      throw new GwgError(
        'GOOGLE_RESPONSE',
        'Search Console returned a malformed sitemap entry.',
      )
    out.push({
      path: s.path,
      lastSubmitted: str(s.lastSubmitted),
      lastDownloaded: str(s.lastDownloaded),
      isPending: s.isPending === true,
      isSitemapsIndex: s.isSitemapsIndex === true,
      type: str(s.type) ?? 'unknown',
      warnings: count(s.warnings),
      errors: count(s.errors),
      contents: (Array.isArray(s.contents) ? s.contents : []).map((c) => {
        const x = (c ?? {}) as Record<string, unknown>
        return {
          type: str(x.type) ?? 'unknown',
          submitted: count(x.submitted),
        }
      }),
    })
  }
  return out
}
