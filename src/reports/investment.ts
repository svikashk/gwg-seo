import { z } from 'zod'
import { GwgError, report } from '../model.js'
import { modelSeoInvestment } from './investment-analysis.js'
import { define } from './shared.js'

const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}]+$/u)
const amount = z.number().min(0).max(1e12)
const rate = z.number().min(0).max(100)
const delay = z.number().int().min(0).max(999)
const plan = z.strictObject({
  name: label.describe('Unique short name for this alternative.'),
  visits: amount
    .positive()
    .describe('Additional organic sessions per month at full ramp.'),
  ramp: delay.describe('Months to full traffic. Zero means immediate.'),
  visitToLead: rate.describe(
    'Percent of visits producing a lead under the chosen definition.',
  ),
  leadToOpp: rate.describe('Percent of leads becoming opportunities.'),
  winRate: rate.describe('Percent of mature opportunities won.'),
  dealSize: amount.describe('First-year value per won deal.'),
  margin: rate.describe('Gross margin in percent.'),
  cycle: delay.describe('Whole months from opportunity creation to close.'),
  monthlyCost: amount.describe(
    'Monthly program cost, including internal time.',
  ),
  setupCost: amount.describe(
    'One-time cost charged in month one. Enter zero if none.',
  ),
})
export const investmentSchema = z.strictObject({
  conversion: label.describe(
    'Define a completed lead action. Confirm the event and deduplication rule with the owner.',
  ),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .describe(
      'One three-letter currency code used throughout. No exchange conversion.',
    ),
  months: z
    .number()
    .int()
    .min(1)
    .max(60)
    .describe('Common 1 to 60 month comparison window.'),
  plans: z
    .array(plan)
    .min(1)
    .max(8)
    .describe(
      'Alternative plans using the same currency, event and revenue basis. Rates are percentages.',
    ),
  includeMonthly: z
    .boolean()
    .optional()
    .describe('Include monthly projections for each plan. Default false.'),
})
export const reports = [
  define({
    id: 'reporting.investment',
    category: 'reporting',
    requires: [],
    description:
      'Compare SEO investment plans on modeled contribution, payback, break-even traffic and downside under 25% fewer visits. Uses supplied assumptions only.',
    schema: investmentSchema,
    run: async (input) => {
      const { months, conversion, currency, plans } = input
      if (new Set(plans.map((p) => p.name.toLowerCase())).size !== plans.length)
        throw new GwgError('INVALID_INPUT', 'Give each plan a distinct name.')
      const models = plans.map(({ name, ...terms }) => {
        try {
          return { name, model: modelSeoInvestment({ ...terms, months }) }
        } catch (e) {
          throw new GwgError(
            'INVALID_INPUT',
            e instanceof RangeError ? e.message : 'Check the planning inputs.',
          )
        }
      })
      const rows = models.map(({ name, model: m }, i) => ({
        basis: 'scenario',
        currency,
        conversion,
        months,
        ...plans[i],
        name,
        pipelineCreated: m.totals.pipeline,
        wonValue: m.totals.revenue,
        expectedValueAfterWindow: m.pipelineAfterHorizon,
        grossProfit: m.grossProfit,
        totalCost: m.totals.cost,
        contribution: m.contribution,
        roiFraction: m.roi,
        paybackMonth: m.payback,
        breakEvenVisits: m.breakEven.fullRampVisits,
        breakEvenVisitsWithinInputLimits: m.breakEven.withinInputLimits,
        breakEvenWinRateFraction: m.breakEven.winRate,
        possibleByWinRate: m.breakEven.possibleByWinRate,
        monthlyCostCeiling: m.breakEven.monthlyCostCeiling,
        downsideContribution: m.downside.contribution,
        downsideRoiFraction: m.downside.roi,
      }))
      const leaders = (key: 'contribution' | 'downsideContribution') => {
        const best = rows.reduce((a, b) => (a[key] >= b[key] ? a : b))
        if (best[key] <= 0) return []
        // Equivalent funnels can leave different rounding residues after
        // subtracting spend. Compare at the scale of both operands.
        return rows
          .filter((r) => {
            const scale = Math.max(
              best.grossProfit,
              best.totalCost,
              r.grossProfit,
              r.totalCost,
            )
            return (
              r[key] > 0 && best[key] - r[key] <= 32 * Number.EPSILON * scale
            )
          })
          .map((r) => r.name)
      }
      const base = leaders('contribution'),
        downside = leaders('downsideContribution')
      return report(
        'reporting.investment',
        {
          basis: 'supplied assumptions',
          currency,
          conversion,
          months,
          rows,
          highestPositiveContribution: { base, downside },
          ...(input.includeMonthly
            ? {
                monthly: models.flatMap(({ name, model }) =>
                  model.rows.map((row) => ({ name, ...row })),
                ),
              }
            : {}),
          nextCheck: !base.length
            ? 'No plan has positive modeled contribution in this window. Check timing, margin and acquisition assumptions before committing spend.'
            : base.length > 1
              ? 'The highest modeled contributions tie. Compare downside, timing and the strength of the evidence behind each assumption.'
              : base.some((n) => downside.includes(n))
                ? 'Check whether actual qualified visits can meet the break-even volume of the leading plan.'
                : 'The leading choice changes or loses its surplus with 25% fewer visits. Validate the traffic assumption before allocating budget.',
        },
        [
          'Scenarios only. No analytics, CRM or provider reads. Confirm conversion definitions, cohort maturity, currency and costs separately. Do not sum alternatives.',
          'Visits ramp linearly. Leads become opportunities in the same month. Expected first-year value enters the model at close. Contribution subtracts program costs from modeled gross profit and does not measure incremental return or cash received.',
          'Confirm the currency label. Only its three-letter format is checked. When breakEvenVisitsWithinInputLimits is false the theoretical volume exceeds a model limit. Even an in-range target needs separate demand evidence.',
          'The downside applies 25% fewer visits throughout with fixed costs and rates. It is a sensitivity check. Input rates use percent. Computed rates and ROI are fractions. Null indicates a missing denominator, no payback in the window or an infeasible cost ceiling.',
        ],
      )
    },
  }),
]
