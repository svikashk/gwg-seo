export type CwvStatus = 'good' | 'needs-improvement' | 'poor'

/** Google's Core Web Vitals thresholds: good is <= good, poor is > poor. */
export const CWV_METRICS = [
  {
    key: 'largest_contentful_paint',
    name: 'LCP',
    unit: 'ms',
    good: 2500,
    poor: 4000,
  },
  {
    key: 'interaction_to_next_paint',
    name: 'INP',
    unit: 'ms',
    good: 200,
    poor: 500,
  },
  {
    key: 'cumulative_layout_shift',
    name: 'CLS',
    unit: 'score',
    good: 0.1,
    poor: 0.25,
  },
  {
    key: 'first_contentful_paint',
    name: 'FCP',
    unit: 'ms',
    good: 1800,
    poor: 3000,
  },
  {
    key: 'experimental_time_to_first_byte',
    name: 'TTFB',
    unit: 'ms',
    good: 800,
    poor: 1800,
  },
] as const

/** Status of a p75 against Google's thresholds. */
export function cwvStatus(
  value: number,
  thresholds: { good: number; poor: number },
): CwvStatus {
  if (value <= thresholds.good) return 'good'
  return value > thresholds.poor ? 'poor' : 'needs-improvement'
}

export function cwvRegression(
  before: number,
  after: number,
  thresholds: { good: number; poor: number },
) {
  return (
    cwvStatus(after, thresholds) !== 'good' &&
    (cwvStatus(before, thresholds) === 'good' ||
      (before > 0 && after >= before * 1.2))
  )
}
