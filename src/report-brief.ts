import { coverageGaps, type Finding, type Report } from './model.js'
import { pathOnly } from './reports/conversions.js'

// Use a positive list. Never copy arbitrary provider payloads, answer bodies,
// project profiles or input arguments just to fill the remaining space.
const fields = `
  dryRun batchDigest previewOmitted rejectedCount estimateOnly pricesChecked estimatedUsdMax estimatedAhrefsUnitsMax
  estimatedCost cost costUsd providerCostUsd usage skippedCalls submission
  checkpointStatus checkpointMode excludedConversionChecks
  saved webhook savedAs savedSnapshot snapshot freshSnapshot previousSnapshot savedBaseline
  project site url start startDate endDate window previousWindow scope mode
  domain host origin siteUrl pageUrl target available limitation
  provider searchType dimensions eventName countScope rowCountKnown returnedRows
  totalRows observed remembered summaryOnly truncated thresholded sampled groupedOther
  basis currency attribution qualifiedStage confidence sample limits
  mentionRule previousMentionRule status score points allowed actionable counts pageVerification evidenceCoverage previousCoverage controlSummary
  oldCount newCount sampleOnly observedRows hidden hiddenQuestions flagsWithheld omittedQueries unreadable samples samplingStats providers models trafficScope
  contactsRead contactsAnalyzed exposureReview evidence totals customerFit conversionGoal learning commercial today next
  summary triggerCheck nextCheck nextStep interpretation criteria requests attempted
  discovered remaining bytes total count clicks impressions ctr position wordCount
  months conversion highestPositiveContribution notes dailyAverages matchedQueries hiddenQueries
  protocol authorized port registeredAt ageDays httpStatus asOf formFactor
  robotsStatus userAgent sitemapUrls sitemapUrlsLinked linksComplete sitemapComplete
  crawlId records pagesFetched pagesAnnotated sitemapUrlsAnnotated returnCounts targetCounts findingCounts matched nextOffset legacyPages nodes edges pagesCrawled parsed verified inspected usable keyVerified urlCount
  requested measured unknown found top3 meanRankWhenFound dimensionHeaders metricHeaders
  unverified unknownPermissions beforeId afterId current previous
`
  .trim()
  .split(/\s+/)
const tables = `
  calls pairs events byChannel rows actions results pages issues checks runs byAssistant
  rankingExposure landingPages byLandingPage byConversionPage topFixes failures
  crawlers templates traces topPages domains anchors keywords groups linkChecks
  suggestions periods metrics crawls icons cells plan changes broken entries
`
  .trim()
  .split(/\s+/)

const size = (item: unknown) => Buffer.byteLength(JSON.stringify(item, null, 2))

// Preserve complete observations or omit them. Clipping prose can drop
// qualifications, and truncating a number or URL can change its meaning.
function clean<T>(value: T) {
  let redacted = false
  const safe = JSON.stringify(value, (key, v) => {
    if (
      /^(?:queryFanOut|password|secret|webhookUrl|authorization|(?:access|refresh)[_-]?token|token|email|phone|api[_-]?key)$/i.test(
        key,
      )
    ) {
      redacted = true
      return '[redacted]'
    }
    if (typeof v !== 'string') return v
    const text = v
      .replace(/https?:\/\/[^\s<>"']+/gi, (url: string) => {
        try {
          const u = new URL(url)
          const path = pathOnly(u.pathname)
          if (!path.startsWith('/') || u.username || u.password)
            return '[redacted]'
          return u.search || u.hash ? u.origin + path : url
        } catch {
          return '[redacted]'
        }
      })
      .replace(/\b[^\s<>@]+@[^\s<>@]+/g, '[redacted]')
      .replace(
        /\b(?:bearer\s+|(?:token|secret|password|api[_-]?key)\s*=\s*)[^\s]+/gi,
        '[redacted]',
      )
    const result = text.startsWith('/') ? pathOnly(text) : text
    if (v !== result) redacted = true
    return result
  })
  return { value: JSON.parse(safe) as T, redacted }
}

/** A presentation of a report, never a substitute for the original snapshot.
 * References are JSON Pointers into the original, before any redaction. */
export function briefReport(report: Report) {
  const gaps = coverageGaps(report.coverage)
  const notes = report.coverage.notes ?? []
  const data =
    report.data &&
    typeof report.data === 'object' &&
    !Array.isArray(report.data)
      ? (report.data as Record<string, unknown>)
      : { value: report.data }
  const values = Object.values(data).filter((v) => v !== undefined)
  const omitted = {
    gaps: gaps.length,
    notes: notes.length,
    findings: report.findings.length,
    dataFields: values.length,
    rows: values.filter(Array.isArray).reduce((sum, v) => sum + v.length, 0),
  }
  const brief = {
    view: 'brief' as const,
    reportSchemaVersion: report.schemaVersion,
    id: report.id,
    generatedAt: report.generatedAt,
    coverage: {
      status: report.coverage.status,
      gaps: [] as string[],
      notes: [] as string[],
    },
    findings: [] as (Finding & { ref: string })[],
    evidence: [] as { ref: string; value: unknown }[],
    omitted,
    redacted: false,
    recovery:
      'Coverage describes the source. Inspect the full report for omitted or redacted details. Check saved results first. Repeating a run can incur charges or repeat changes.',
  }
  const append = <T>(list: T[], item: T, max: number) => {
    if (size(item) > max) return false
    const safe = clean(item)
    list.push(safe.value)
    if (size(brief) > 12000) {
      list.pop()
      return false
    }
    if (safe.redacted) brief.redacted = true
    return true
  }
  for (const [kind, messages] of [
    ['gaps', gaps],
    ['notes', notes],
  ] as const) {
    for (const message of messages.slice(0, 4))
      if (append(brief.coverage[kind], message, 500)) omitted[kind]--
  }
  for (const [i, finding] of report.findings.slice(0, 3).entries()) {
    const { code, url, severity, observation, verify } = finding
    const hide =
      code.startsWith('indexnow-key-') ||
      !!(report.id === 'site.bot-access' && data.http)
    if (
      append(
        brief.findings,
        {
          code,
          url: hide ? '[redacted]' : url,
          severity,
          observation,
          verify,
          ref: `/findings/${i}`,
        },
        900,
      )
    ) {
      if (hide) brief.redacted = true
      omitted.findings--
    }
  }
  if (report.id === 'search.ai-features' && data.pageExport) {
    for (const key of ['pageExport', 'failedSources']) {
      if (
        data[key] !== undefined &&
        append(brief.evidence, { ref: '/data/' + key, value: data[key] }, 580)
      )
        omitted.dataFields--
    }
    const details = data.coverageDetails as Record<string, unknown>
    if (details)
      for (const key of ['capped', 'listed', 'missingDays', 'missingWeb'])
        append(
          brief.evidence,
          { ref: '/data/coverageDetails/' + key, value: details[key] },
          260,
        )
  }
  if (
    report.id === 'search.update-impact' ||
    report.id === 'search.update-winners-losers'
  ) {
    for (const key of [
      'source',
      'requestedDays',
      'shortened',
      'provisional',
      'dailyComplete',
      'missingDays',
      'before',
      'after',
      'rowsAtLimit',
      'matchedPages',
    ]) {
      if (
        data[key] !== undefined &&
        append(brief.evidence, { ref: '/data/' + key, value: data[key] }, 600)
      )
        omitted.dataFields--
    }
    const calendar = data.calendar as Record<string, unknown> | undefined
    if (calendar) {
      append(
        brief.evidence,
        { ref: '/data/calendar/checked', value: calendar.checked },
        100,
      )
      if (Array.isArray(calendar.overlaps))
        for (const [i, event] of calendar.overlaps.slice(0, 3).entries()) {
          for (const key of ['start', 'end', 'before', 'rollout', 'after'])
            append(
              brief.evidence,
              {
                ref: '/data/calendar/overlaps/' + i + '/' + key,
                value: event[key],
              },
              140,
            )
        }
    }
    const comparison = data.windowComparison as
      | Record<string, unknown>
      | undefined
    if (comparison)
      append(
        brief.evidence,
        { ref: '/data/windowComparison/delta', value: comparison.delta },
        460,
      )
  }
  if (
    ['site.render-compare', 'site.cwv-history'].includes(report.id) &&
    data.sample &&
    typeof data.sample === 'object'
  ) {
    const sample = data.sample as Record<string, unknown>
    for (const key of [
      'mode',
      'crawlId',
      'records',
      'eligiblePages',
      'eligibleTemplates',
      'omittedTemplates',
      'templateOffset',
      'nextTemplateOffset',
    ]) {
      append(
        brief.evidence,
        { ref: `/data/sample/${key}`, value: sample[key] },
        200,
      )
    }
  }
  if (
    report.id === 'site.cwv-history' &&
    data.sample &&
    typeof data.sample === 'object'
  ) {
    const sample = data.sample as Record<string, unknown>
    for (const field of ['maxRequests', 'estimatedUsdMax'])
      append(
        brief.evidence,
        { ref: `/data/sample/${field}`, value: sample[field] },
        140,
      )
    append(
      brief.evidence,
      { ref: '/data/formFactor', value: data.formFactor },
      140,
    )
    if (data.analysis && typeof data.analysis === 'object') {
      const a = data.analysis as Record<string, unknown>
      append(brief.evidence, { ref: '/data/analysis/end', value: a.end }, 140)
      for (const key of ['groups', 'checks']) {
        const table = a[key]
        if (Array.isArray(table))
          for (const [i, value] of table.slice(0, 2).entries())
            append(
              brief.evidence,
              { ref: `/data/analysis/${key}/${i}`, value },
              750,
            )
      }
    }
  }
  if (
    report.id.startsWith('index.') &&
    data.selection &&
    typeof data.selection === 'object'
  ) {
    // Keep continuation state even when retryUrls is too large for an agent.
    // The parent stays in the omitted count because this omits the raw URL list.
    const selection = data.selection as Record<string, unknown>
    for (const field of [
      'listed',
      'offset',
      'selected',
      'attempted',
      'unattempted',
      'retryCount',
      'nextCursor',
    ]) {
      const value = selection[field]
      if (value !== undefined)
        append(brief.evidence, { ref: `/data/selection/${field}`, value }, 200)
    }
  }
  if (
    report.id === 'issues.outcomes' &&
    data.controlSummary &&
    Array.isArray(data.issues)
  ) {
    for (const [i, issue] of data.issues.slice(0, 3).entries()) {
      const key = issue?.newCheckpoints?.length
        ? 'newCheckpoints'
        : 'checkpoints'
      const points = issue?.[key]
      if (!Array.isArray(points) || !points.length) continue
      const j = points.length - 1
      const point = points[j]
      if (!point?.search?.control) continue
      const ref = `/data/issues/${i}/${key}/${j}`
      append(
        brief.evidence,
        { ref: `/data/issues/${i}/id`, value: issue.id },
        140,
      )
      append(brief.evidence, { ref: `${ref}/day`, value: point.day }, 140)
      append(
        brief.evidence,
        { ref: `${ref}/search/changePct`, value: point.search.changePct },
        180,
      )
      append(
        brief.evidence,
        { ref: `${ref}/search/control`, value: point.search.control },
        1300,
      )
    }
  }
  if (report.id === 'reporting.share-of-voice' && Array.isArray(data.groups)) {
    // Keep the last two points with their sample counts and comparability.
    // Long series remain omitted as complete rows in the brief.
    for (const [i, g] of data.groups.slice(0, 2).entries()) {
      if (!g || !Array.isArray(g.points) || g.points.length <= 2) continue
      append(
        brief.evidence,
        { ref: `/data/groups/${i}/group`, value: g.group },
        250,
      )
      for (let j = g.points.length - 2; j < g.points.length; j++)
        append(
          brief.evidence,
          { ref: `/data/groups/${i}/points/${j}`, value: g.points[j] },
          850,
        )
    }
  }
  if (
    report.id === 'ai.visibility-score' &&
    data.review &&
    typeof data.review === 'object'
  ) {
    const review = data.review as Record<string, unknown>
    for (const key of [
      'requested',
      'eligible',
      'selected',
      'labelsReceived',
      'mentions',
      'citations',
    ]) {
      if (Object.hasOwn(review, key))
        append(
          brief.evidence,
          { ref: `/data/review/${key}`, value: review[key] },
          2800,
        )
    }
  }
  if (
    report.id === 'ai.visibility-score' &&
    !data.review &&
    Array.isArray(data.scorecard)
  ) {
    const entities = data.scorecard[0]?.entities
    if (Array.isArray(entities))
      for (const [i, entity] of entities.slice(0, 3).entries())
        append(
          brief.evidence,
          { ref: `/data/scorecard/0/entities/${i}`, value: entity },
          900,
        )
  }
  if (
    !data.review &&
    (report.id === 'ai.visibility-score' || report.id === 'ai.competitor-gaps')
  ) {
    const groups = (data.promptBreakdown as { groups?: unknown })?.groups
    if (Array.isArray(groups))
      for (const [i, value] of groups.slice(0, 4).entries()) {
        if (value?.promptScope === 'neutral' || value?.planned)
          append(
            brief.evidence,
            { ref: `/data/promptBreakdown/groups/${i}`, value },
            2000,
          )
      }
    const pairs = (data.commercial as { opportunities?: unknown })
      ?.opportunities
    if (Array.isArray(pairs))
      for (const key of ['priorityPoints', 'comparisonPoints']) {
        const i = pairs.findIndex((p) => p?.[key] > 0)
        if (i >= 0)
          append(
            brief.evidence,
            { ref: `/data/commercial/opportunities/${i}`, value: pairs[i] },
            1400,
          )
      }
  }
  if (!data.review && report.id.startsWith('ai.') && data.fanOut) {
    const fanOut = data.fanOut as { summary: unknown; groups: unknown }
    append(
      brief.evidence,
      { ref: '/data/fanOut/summary', value: fanOut.summary },
      1100,
    )
    if (data.previousFanOut)
      append(
        brief.evidence,
        { ref: '/data/previousFanOut', value: data.previousFanOut },
        1100,
      )
    // The group index and examples point to the private search terms without copying them.
    if (Array.isArray(fanOut.groups)) {
      const i = fanOut.groups.findIndex((g) => g.repeatedQueries > 0)
      if (i >= 0)
        append(
          brief.evidence,
          {
            ref: `/data/fanOut/groups/${i}/examples`,
            value: fanOut.groups[i].examples,
          },
          750,
        )
    }
  }
  if (report.id === 'ai.prompt-changes' && Array.isArray(data.rates))
    for (const [i, value] of data.rates.slice(0, 2).entries())
      append(brief.evidence, { ref: `/data/rates/${i}`, value }, 1500)
  if (report.id === 'ai.citations') {
    const check = data.targetVerification as Record<string, unknown> | undefined
    if (check && Array.isArray(check.perRun)) {
      append(
        brief.evidence,
        { ref: '/data/targetVerification/trend', value: check.trend },
        140,
      )
      for (
        let i = Math.max(0, check.perRun.length - 2);
        i < check.perRun.length;
        i++
      )
        append(
          brief.evidence,
          {
            ref: `/data/targetVerification/perRun/${i}`,
            value: check.perRun[i],
          },
          300,
        )
    }
    const join = data.referrals as Record<string, unknown> | null
    if (join && Array.isArray(join.withheld)) {
      for (const field of ['limited', 'withheldCount', 'citedAndReferred'])
        append(
          brief.evidence,
          { ref: `/data/referrals/${field}`, value: join[field] },
          140,
        )
      for (const [i, row] of join.withheld.slice(0, 2).entries())
        append(
          brief.evidence,
          { ref: `/data/referrals/withheld/${i}`, value: row },
          950,
        )
    }
  }
  if (
    report.id === 'site.ai-bot-fetches' &&
    data.httpEvidence &&
    typeof data.httpEvidence === 'object'
  ) {
    const http = data.httpEvidence as Record<string, unknown>
    for (const key of [
      'requests',
      'pairs',
      'unknownPolicy',
      'denied',
      'rateLimited',
      'allowedButDenied',
      'allowedButDeniedPairs',
      'alsoFetched',
    ])
      append(
        brief.evidence,
        { ref: `/data/httpEvidence/${key}`, value: http[key] },
        180,
      )
    append(brief.evidence, { ref: '/data/evidence', value: data.evidence }, 180)
  }
  if (
    report.id === 'site.bot-access' &&
    data.http &&
    typeof data.http === 'object'
  ) {
    const sample = data.http as Record<string, unknown>
    for (const field of ['source', 'summary'])
      append(
        brief.evidence,
        { ref: `/data/http/${field}`, value: sample[field] },
        900,
      )
    for (const field of ['policySource', 'policyAvailable', 'robotsStatus'])
      append(brief.evidence, { ref: `/data/${field}`, value: data[field] }, 160)
    if (Array.isArray(sample.rows)) {
      const i = sample.rows.findIndex((row) => row.allowedButDenied === true)
      if (i !== -1)
        for (const field of [
          'agent',
          'observedAt',
          'status',
          'allowedButDenied',
        ])
          append(
            brief.evidence,
            {
              ref: `/data/http/rows/${i}/${field}`,
              value: sample.rows[i][field],
            },
            185,
          )
    }
  }
  if (report.id === 'keywords.serp-clusters') {
    for (const field of ['match', 'threshold', 'method'])
      if (data[field] !== undefined)
        append(
          brief.evidence,
          { ref: `/data/${field}`, value: data[field] },
          1100,
        )
    if (data.mode === 'lexical' && Array.isArray(data.clusters)) {
      for (const [i, c] of data.clusters.slice(0, 2).entries()) {
        for (const field of [
          'id',
          'queryCount',
          'volume',
          'knownVolume',
          'missingVolume',
        ])
          append(
            brief.evidence,
            { ref: `/data/clusters/${i}/${field}`, value: c[field] },
            150,
          )
      }
    }
  }
  if (report.id === 'ai.bing-citations') {
    for (const field of ['comparable', 'incomplete']) {
      if (
        data.pageWeeks &&
        typeof data.pageWeeks === 'object' &&
        Object.hasOwn(data.pageWeeks, field)
      ) {
        append(
          brief.evidence,
          {
            ref: `/data/pageWeeks/${field}`,
            value: (data.pageWeeks as Record<string, unknown>)[field],
          },
          180,
        )
      }
    }
  }
  const bingFields =
    report.id === 'ai.bing-citations'
      ? [
          'countBasis',
          'totalCitations',
          'citedPages',
          'incomplete',
          'missingDays',
          'trend',
        ]
      : report.id.startsWith('bing.')
        ? ['siteUrl']
        : []
  const queryFields =
    report.id === 'setup.status'
      ? ['setup', 'credentials']
      : report.id === 'search.agent-queries'
        ? ['wordingOnly', 'agentImpressionShare', 'thresholds', 'offset']
        : report.id === 'analytics.conversions'
          ? ['property', 'selectionSource', 'rankingScope']
          : []
  for (const key of [...bingFields, ...queryFields, ...fields]) {
    if (
      ['site.render-compare', 'site.cwv-history'].includes(report.id) &&
      key === 'sample'
    )
      continue
    if (!Object.hasOwn(data, key)) continue
    const value = data[key]
    if (value === undefined) continue
    const ref = `/data/${key}`
    const decision = key === 'today' || key === 'next'
    if (
      append(
        brief.evidence,
        { ref, value },
        decision
          ? 2600
          : key === 'exposureReview'
            ? 2300
            : key === 'commercial' && report.id === 'issues.next'
              ? 1900
              : 1300,
      )
    ) {
      omitted.dataFields--
      if (Array.isArray(value)) omitted.rows -= value.length
    } else if (decision && value && typeof value === 'object') {
      // When the full decision cannot fit, only show intact fields. The
      // parent still counts as omitted, and its original confidence is kept.
      for (const field of [
        'id',
        'confidence',
        'code',
        'change',
        'verification',
        'commercialEvidence',
      ]) {
        const v = (value as Record<string, unknown>)[field]
        if (v !== undefined)
          append(
            brief.evidence,
            { ref: `${ref}/${field}`, value: v },
            field === 'commercialEvidence' ? 1800 : 500,
          )
      }
    }
  }
  let samples = 0
  for (const key of tables) {
    if (report.id === 'site.bot-access' && data.http && key === 'crawlers')
      continue
    if (
      report.id === 'search.agent-queries' &&
      key === 'rows' &&
      Array.isArray(data.rows) &&
      data.rows.some((v) => v && typeof v === 'object' && 'query' in v)
    )
      continue
    const table = data[key]
    if (!Array.isArray(table) || samples >= 6) continue
    if (
      !table.length &&
      append(brief.evidence, { ref: `/data/${key}`, value: [] }, 100)
    )
      omitted.dataFields--
    let shown = 0
    for (const [i, row] of table.slice(0, 2).entries()) {
      if (samples >= 6) break
      if (
        append(brief.evidence, { ref: `/data/${key}/${i}`, value: row }, 1250)
      ) {
        samples++
        shown++
        omitted.rows--
      }
    }
    if (shown && shown === table.length) omitted.dataFields--
  }
  return brief
}
