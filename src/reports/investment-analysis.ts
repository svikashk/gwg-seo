// Pure planning arithmetic shared by Node, MCP and the browser calculator.
// Input rates are percentages. Output rates and ROI are fractions.
export type InvestmentPlan = {
  months: number
  visits: number
  ramp: number
  visitToLead: number
  leadToOpp: number
  winRate: number
  dealSize: number
  cycle: number
  monthlyCost: number
  setupCost?: number
  margin: number
}

const rates = ['visitToLead', 'leadToOpp', 'winRate', 'margin'] as const
const periods = ['months', 'ramp', 'cycle'] as const
const amounts = ['visits', 'monthlyCost', 'setupCost', 'dealSize'] as const

/** Avoid false losses strictly due to floating point cancellation at break-even. */
function difference(gross: number, cost: number) {
  const delta = gross - cost
  return Math.abs(delta) <= Number.EPSILON * 32 * Math.max(gross, cost)
    ? 0
    : delta
}

export function modelSeoInvestment(input: InvestmentPlan) {
  const a = {
    ...input,
    setupCost: input.setupCost === undefined ? 0 : input.setupCost,
  }
  for (const k of [...rates, ...periods, ...amounts]) {
    if (!Number.isFinite(a[k]) || a[k] < 0 || a[k] > 1e12)
      throw new RangeError(
        `Use a finite nonnegative number up to one trillion for ${k}.`,
      )
  }
  if (
    !periods.every((k) => Number.isInteger(a[k])) ||
    a.months < 1 ||
    a.months > 60 ||
    a.ramp > 999 ||
    a.cycle > 999
  )
    throw new RangeError(
      'Use 1 to 60 whole months and 0 to 999 months for ramp and cycle.',
    )
  if (!a.visits)
    throw new RangeError(
      'Enter a positive number of extra visits at full ramp.',
    )
  for (const k of rates) {
    if (a[k] > 100)
      throw new RangeError(`${k} must be between 0 and 100 percent.`)
    a[k] /= 100
  }
  const rows = []
  const totals = {
    visits: 0,
    leads: 0,
    opps: 0,
    deals: 0,
    revenue: 0,
    pipeline: 0,
    cost: 0,
  }
  const cohorts: number[] = []
  let payback: number | null = null
  let matureOpps = 0
  for (let month = 1; month <= a.months; month++) {
    const visits = a.visits * (a.ramp ? Math.min(1, month / a.ramp) : 1)
    const leads = visits * a.visitToLead
    const opps = leads * a.leadToOpp
    cohorts.push(opps)
    const closing = cohorts[month - 1 - a.cycle] ?? 0
    matureOpps += closing
    const deals = closing * a.winRate
    const revenue = deals * a.dealSize
    const pipeline = opps * a.dealSize
    const cost = a.monthlyCost + (month === 1 ? a.setupCost : 0)
    totals.visits += visits
    totals.leads += leads
    totals.opps += opps
    totals.deals += deals
    totals.revenue += revenue
    totals.pipeline += pipeline
    totals.cost += cost
    const cumProfit = difference(totals.revenue * a.margin, totals.cost)
    if (
      payback === null &&
      cumProfit >= 0 &&
      totals.cost > 0 &&
      totals.revenue > 0
    )
      payback = month
    rows.push({
      month,
      visits,
      leads,
      opps,
      deals,
      revenue,
      pipeline,
      cost,
      cumRevenue: totals.revenue,
      cumCost: totals.cost,
      cumProfit,
    })
  }
  const grossProfit = totals.revenue * a.margin
  const contribution = difference(grossProfit, totals.cost)
  const pipelineAfterHorizon = cohorts
    .slice(Math.max(0, a.months - a.cycle))
    .reduce((sum, n) => sum + n * a.winRate * a.dealSize, 0)
  const grossAtAllWins = matureOpps * a.dealSize * a.margin
  const winRateNeeded =
    totals.cost && grossAtAllWins ? totals.cost / grossAtAllWins : null
  const visitsNeeded =
    totals.cost && grossProfit ? a.visits * (totals.cost / grossProfit) : null
  const downside = difference(grossProfit * 0.75, totals.cost)
  const roi = totals.cost ? contribution / totals.cost : null
  const costPerLead = totals.leads ? totals.cost / totals.leads : null
  const costPerOpp = totals.opps ? totals.cost / totals.opps : null
  if (
    [winRateNeeded, visitsNeeded, roi, costPerLead, costPerOpp].some(
      (x) => x !== null && !Number.isFinite(x),
    ) ||
    Math.max(totals.cost, totals.pipeline, totals.revenue) >
      Number.MAX_SAFE_INTEGER
  )
    throw new RangeError(
      'Model amounts are outside the supported range. Check units and rates.',
    )
  const fullRampVisits =
    visitsNeeded === null
      ? null
      : Math.ceil(
          difference(visitsNeeded, Math.round(visitsNeeded)) === 0
            ? Math.round(visitsNeeded)
            : visitsNeeded,
        )
  return {
    assumptions: a,
    rows,
    totals,
    grossProfit,
    contribution,
    payback,
    roi,
    costPerLead,
    costPerOpp,
    pipelineAfterHorizon,
    breakEven: {
      fullRampVisits,
      withinInputLimits:
        fullRampVisits === null
          ? null
          : fullRampVisits <= 1e12 &&
            (totals.pipeline / a.visits) * fullRampVisits <=
              Number.MAX_SAFE_INTEGER,
      winRate: winRateNeeded,
      possibleByWinRate: totals.cost
        ? difference(grossAtAllWins, totals.cost) >= 0
        : null,
      monthlyCostCeiling:
        grossProfit < a.setupCost && difference(grossProfit, a.setupCost) < 0
          ? null
          : difference(grossProfit, a.setupCost) / a.months,
    },
    downside: {
      fullRampVisits: a.visits * 0.75,
      contribution: downside,
      roi: totals.cost ? downside / totals.cost : null,
    },
  }
}
