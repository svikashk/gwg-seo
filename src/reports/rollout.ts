// Calendar arithmetic is deliberately independent of the host time zone.
// Date-only labels come from the property, not from parsing local midnights.
export type RolloutEvent = {
  start: string
  end: string
  name: string
  url?: string
}
export type RolloutObservation = {
  date: string
  clicks: number
  impressions: number
}
export type RolloutOptions = {
  start: string
  end: string
  days: number
  rows: RolloutObservation[]
  events?: RolloutEvent[]
  selectedUrl?: string
  capped?: boolean
}
function check(value: unknown, why: string): asserts value {
  if (!value) throw Error(why)
}
const dayMs = 86400000
function serial(date: string) {
  const message = 'Use valid YYYY-MM-DD dates.'
  check(
    typeof date === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date),
    message,
  )
  const time = Date.parse(date + 'T00:00:00Z')
  check(
    Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date,
    message,
  )
  return time / dayMs
}
function label(n: number) {
  const date = new Date(n * dayMs).toISOString()
  check(
    date[4] === '-',
    'Use dates that keep the full comparison within four-digit years.',
  )
  return date.slice(0, 10)
}
function range(start: string, end: string, days: number) {
  const first = serial(start),
    last = serial(end)
  check(
    first <= last && last - first < 120,
    'Use valid rollout dates in order spanning at most 120 days.',
  )
  check(
    Number.isInteger(days) && days >= 1 && days <= 60,
    'Use 1 to 60 days per comparison window.',
  )
  return { first, last, lower: first - days, upper: last + days }
}

export function rolloutCalendar({
  start,
  end,
  days,
  events,
  selectedUrl,
}: Omit<RolloutOptions, 'rows'>) {
  const { first, last, lower, upper } = range(start, end, days)
  check(
    events === undefined || (Array.isArray(events) && events.length <= 500),
    'Supply at most 500 calendar events.',
  )
  const seen = new Set<string>()
  let selected = false
  const overlaps = []
  for (const event of events ?? []) {
    check(
      event &&
        typeof event.name === 'string' &&
        event.name.trim() &&
        event.name.length <= 180 &&
        !/[\p{Cc}]/u.test(event.name),
      'Supply a short name for each event.',
    )
    const a = serial(event.start),
      b = serial(event.end)
    check(b >= a, 'Supply calendar events with the start on or before the end.')
    const name = event.name.trim(),
      url = event.url
    check(
      url === undefined ||
        (typeof url === 'string' &&
          /^https:\/\/status\.search\.google\.com\/incidents\/[\w-]{1,200}$/.test(
            url,
          )),
      'Use a Google Search Status incident URL.',
    )
    const identity =
      url ?? JSON.stringify([name.toLowerCase(), event.start, event.end])
    check(
      !seen.has(identity),
      'Duplicate calendar event. Keep one row per event.',
    )
    seen.add(identity)
    if (selectedUrl !== undefined && url === selectedUrl) {
      check(
        event.start === start && event.end === end,
        'The selected update dates changed. Select it again or clear the selection.',
      )
      selected = true
      continue
    }
    if (a > upper || b < lower) continue
    const span = (from: number, to: number) =>
      Math.max(0, Math.min(to, b) - Math.max(from, a) + 1)
    overlaps.push({
      name,
      url: url ?? null,
      start: event.start,
      end: event.end,
      before: span(lower, first - 1),
      rollout: span(first, last),
      after: span(last + 1, upper),
    })
  }
  check(
    selectedUrl === undefined || selected,
    'The selected update was not found in this calendar.',
  )
  return {
    calendarChecked: events !== undefined,
    overlaps: overlaps.sort(
      (a, b) => a.start.localeCompare(b.start) || a.name.localeCompare(b.name),
    ),
  }
}

export function compareRollout(input: RolloutOptions) {
  const { start, end, days, rows } = input
  const { first, last, lower, upper } = range(start, end, days)
  const calendar = rolloutCalendar(input)
  check(
    input.capped === undefined || typeof input.capped === 'boolean',
    'Expected a boolean row limit flag.',
  )
  check(
    Array.isArray(rows) && rows.length <= 10000,
    'Supply up to 10,000 daily records.',
  )
  const values = new Map<number, RolloutObservation>()
  let ignoredRows = 0,
    rolloutRows = 0
  for (const r of rows) {
    check(r && typeof r === 'object', 'Supply one record per day.')
    const key = serial(r.date)
    check(
      !values.has(key),
      'Duplicate date ' + r.date + '. Keep one total per day.',
    )
    check(
      [r.clicks, r.impressions].every((n) => Number.isSafeInteger(n) && n >= 0),
      'Use nonnegative whole clicks and impressions. Omit missing days.',
    )
    values.set(key, r)
    if (key < lower || key > upper) ignoredRows++
    if (key >= first && key <= last) rolloutRows++
  }
  const daily = Array.from({ length: upper - lower + 1 }, (_, i) => {
    const n = lower + i,
      row = values.get(n)
    const period = n < first ? 'before' : n <= last ? 'rollout' : 'after'
    return {
      date: label(n),
      period,
      clicks: row?.clicks ?? null,
      impressions: row?.impressions ?? null,
    }
  })
  const window = (period: 'before' | 'after', from: number) => {
    const slice = daily.filter((d) => d.period === period)
    const missing = slice.filter((d) => d.clicks === null).map((d) => d.date)
    const sum = (key: 'clicks' | 'impressions') => {
      if (missing.length || input.capped) return null
      const total = slice.reduce((n, d) => n + (d[key] as number), 0)
      check(
        Number.isSafeInteger(total),
        'The window total exceeds the safe integer range.',
      )
      return total
    }
    const clicks = sum('clicks'),
      impressions = sum('impressions')
    return {
      startDate: label(from),
      endDate: label(from + days - 1),
      observed: days - missing.length,
      missing,
      clicks,
      impressions,
      ctr: impressions && clicks !== null ? clicks / impressions : null,
    }
  }
  const before = window('before', lower),
    after = window('after', last + 1)
  const difference = (a: number | null, b: number | null) =>
    a === null || b === null ? null : b - a
  const percent = (a: number | null, b: number | null) =>
    a && b !== null ? Math.round(((b - a) / a) * 1000) / 10 : null
  const rate = difference(before.ctr, after.ctr)
  const delta = {
    clicks: difference(before.clicks, after.clicks),
    impressions: difference(before.impressions, after.impressions),
    clicksPct: percent(before.clicks, after.clicks),
    impressionsPct: percent(before.impressions, after.impressions),
    ctrPoints: rate === null ? null : Math.round(rate * 1e6) / 1e4,
  }
  return {
    before,
    after,
    delta,
    ...calendar,
    days,
    ignoredRows,
    rolloutRows,
    daily,
    capped: input.capped ?? false,
  }
}
