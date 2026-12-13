import { parse } from 'csv-parse/sync'
import { checkpointColumns, weeklyColumns } from './conversion-consent.js'
import { coverageGaps, encoded, GwgError, type Report } from './model.js'
import { comparisonColumns } from './reports/crm-exposure.js'
import { toCsv } from './reports/outcomes-analysis.js'
import { decisionColumns } from './reports/page-priorities.js'
import { disclosedTrace } from './reports/query-trace.js'

export type ExportFormat = 'json' | 'markdown' | 'html' | 'csv' | 'evidence-csv'
type Row = Record<string, unknown>
const record = (v: unknown): v is Row =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const rows = (v: unknown): v is Row[] =>
  Array.isArray(v) && v.length > 0 && v.every(record)
const fields = (r: Report) => (record(r.data) ? r.data : {})
const text = (v: unknown) =>
  v == null ? 'Unknown' : typeof v === 'object' ? JSON.stringify(v) : String(v)
function scopeRows(d: Row) {
  const groups = record(d.promptBreakdown) ? d.promptBreakdown.groups : null
  return rows(groups) ? groups : []
}
function discoveryColumns(groups: Row[], provider: unknown, name: unknown) {
  const group = groups.find(
    (g) => g.provider === provider && g.promptScope === 'neutral',
  )
  if (!group || !rows(group.entities)) return {}
  const entity = group.entities.find((e) => e.name === name)
  return {
    neutralPlanned: group.planned,
    neutralEligible: group.eligible,
    neutralVotes: group.votes,
    neutralMentions: entity?.mentions,
    neutralShareOfVoice: entity?.shareOfVoice,
  }
}
function traceColumns(d: Row, row: Row) {
  const groups = record(d.fanOut) ? d.fanOut.groups : null
  if (!rows(groups)) return {}
  const g = groups.find(
    (g) => g.provider === row.provider && g.prompt === row.prompt,
  )
  if (!g) return {}
  return {
    plannedAttempts: g.planned,
    failedAttempts: g.failed,
    missingAttempts: g.missing,
    observedSearchAnswers: g.observed,
    disclosedAnswers: g.disclosed,
    undisclosedAnswers: g.undisclosed,
    limitedTraces: g.limited,
    uniqueQueries: g.uniqueQueries,
    repeatedQueries: g.repeatedQueries,
  }
}
const findingColumns = ['code', 'severity', 'url', 'observation', 'verify']

/** Keep today's top recommendation even when there are no alternatives. */
function mainTable(r: Report): {
  key: string
  items: Row[]
  columns?: string[]
} {
  const d = fields(r)
  if (r.id === 'setup.status' && d.mode === 'local' && rows(d.checks)) {
    const setup = record(d.setup) ? d.setup : {}
    return {
      key: 'checks',
      items: d.checks.map((row) => ({
        ...row,
        mode: d.mode,
        projectState: setup.project,
        weeklyEventState: setup.event,
        ...checkpointColumns(d),
      })),
    }
  }
  if (
    r.id === 'search.agent-queries' &&
    (d.mode === 'file' || d.mode === 'live') &&
    Array.isArray(d.rows)
  ) {
    const meta = {
      scope: d.scope,
      coverage: r.coverage.status,
      sampleOnly: d.sampleOnly,
      observedRows: d.observedRows,
      hidden: d.hidden,
      ...(d.mode === 'file'
        ? {
            offset: d.offset,
            nextOffset: d.nextOffset,
            duplicates: record(d.summary) ? d.summary.duplicates : undefined,
          }
        : {
            site: d.site,
            startDate: d.startDate,
            endDate: d.endDate,
            searchType: d.searchType,
          }),
      agentThreshold: record(d.thresholds)
        ? d.thresholds.agentThreshold
        : undefined,
      humanThreshold: record(d.thresholds)
        ? d.thresholds.humanThreshold
        : undefined,
      wordingThreshold: record(d.wordingOnly)
        ? d.wordingOnly.defaultThreshold
        : undefined,
    }
    return rows(d.rows)
      ? { key: 'Query patterns', items: d.rows.map((r) => ({ ...r, ...meta })) }
      : { key: 'summary', items: [{ ...meta, shown: 0 }] }
  }
  if (
    [
      'search.topic-map',
      'search.faq-brief',
      'search.quick-wins',
      'search.ctr-gaps',
      'search.cannibalization',
      'search.query-clusters',
      'search.local-queries',
      'search.forum-queries',
      'search.striking-distance',
      'search.prompt-drafts',
    ].includes(r.id) &&
    typeof d.sampleOnly === 'boolean'
  ) {
    const key =
      r.id === 'search.prompt-drafts'
        ? 'byIntent'
        : r.id === 'search.topic-map'
          ? 'topics'
          : r.id === 'search.faq-brief'
            ? 'pages'
            : 'rows'
    const context = {
      coverage: r.coverage.status,
      sampleOnly: d.sampleOnly,
      observedRows: d.observedRows,
      hidden: d.hidden,
      ...(key === 'topics'
        ? {
            flagsWithheld: d.flagsWithheld,
            omittedQueries: d.omittedQueries,
            unclustered: record(d.summary) ? d.summary.unclustered : undefined,
          }
        : {}),
      ...(key === 'pages'
        ? { hiddenQuestionsOnShownPages: d.hiddenQuestions }
        : {}),
    }
    const items = d[key]
    if (rows(items))
      return { key, items: items.map((item) => ({ ...item, ...context })) }
    return { key: 'summary', items: [{ site: d.site, ...context, shown: 0 }] }
  }
  if (
    r.id === 'keywords.lists' &&
    d.action === 'list' &&
    typeof d.unreadable === 'number'
  ) {
    const context = { coverage: r.coverage.status, unreadable: d.unreadable }
    return rows(d.lists)
      ? { key: 'lists', items: d.lists.map((row) => ({ ...row, ...context })) }
      : { key: 'summary', items: [{ ...context, shown: 0 }] }
  }
  if (
    r.id === 'search.ai-features' &&
    record(d.pageExport) &&
    Array.isArray(d.pageEvidence)
  ) {
    const e = d.pageExport
    const coverage = record(d.coverageDetails) ? d.coverageDetails : {}
    const caps = record(coverage.capped) ? coverage.capped : {}
    const info = {
      totalRows: e.total,
      offset: e.offset,
      returned: e.returned,
      nextCursor: e.nextCursor,
      digest: e.digest,
      currentStart: record(d.window) ? d.window.startDate : null,
      currentEnd: record(d.window) ? d.window.endDate : null,
      previousStart: record(d.previousWindow)
        ? d.previousWindow.startDate
        : null,
      previousEnd: record(d.previousWindow) ? d.previousWindow.endDate : null,
      aiCapped: caps.ai,
      previousCapped: caps.previousAi,
      webCapped: caps.overall,
      failedSources: d.failedSources,
      missingDays: coverage.missingDays,
    }
    return {
      key: 'pageEvidence',
      items: rows(d.pageEvidence)
        ? d.pageEvidence.map((row) => ({ ...row, ...info }))
        : [{ page: null, ...info }],
    }
  }
  if (
    r.id === 'search.update-impact' &&
    record(d.windowComparison) &&
    rows(d.windowComparison.daily) &&
    record(d.calendar)
  ) {
    const info = {
      source: d.source,
      searchType: d.searchType,
      requestedDays: d.requestedDays,
      shortened: d.shortened,
      provisional: d.provisional,
      dailyComplete: d.dailyComplete,
      calendarChecked: d.calendar.checked,
    }
    const entries = rows(d.daily) ? d.daily : []
    const events = rows(d.calendar.overlaps) ? d.calendar.overlaps : []
    const days = d.windowComparison.daily.map((row) => ({
      ...info,
      kind: 'day',
      ...row,
      position: entries.find((e) => e.date === row.date)?.position ?? null,
      status:
        row.period === 'rollout'
          ? 'excluded'
          : row.clicks == null
            ? 'missing'
            : 'observed',
    }))
    return {
      key: 'rollout',
      items: [
        ...days,
        ...events.map((row) => ({
          ...info,
          kind: 'overlap',
          event: row.name,
          sourceUrl: row.url,
          startDate: row.start,
          endDate: row.end,
          beforeDays: row.before,
          rolloutDays: row.rollout,
          afterDays: row.after,
        })),
      ],
    }
  }
  if (
    r.id === 'search.update-winners-losers' &&
    Array.isArray(d.winners) &&
    Array.isArray(d.losers) &&
    record(d.calendar)
  ) {
    const items: Row[] = []
    for (const [direction, list] of [
      ['winner', d.winners],
      ['loser', d.losers],
    ] as const) {
      if (!rows(list)) continue
      for (const entry of list) {
        const a = record(entry.before) ? entry.before : {},
          b = record(entry.after) ? entry.after : {}
        items.push({
          direction,
          page: entry.key,
          beforeClicks: a.clicks,
          afterClicks: b.clicks,
          beforeImpressions: a.impressions,
          afterImpressions: b.impressions,
          clickChange: record(entry.change) ? entry.change.clicks : null,
          searchType: d.searchType,
          updateDate: d.updateDate,
          updateEndDate: d.updateEndDate,
          shortened: d.shortened,
          rowsAtLimit: d.rowsAtLimit,
          calendarChecked: d.calendar.checked,
          overlappingEvents:
            Array.isArray(d.calendar.overlaps) && d.calendar.checked
              ? d.calendar.overlaps.length
              : null,
        })
      }
    }
    if (items.length) return { key: 'pageMovements', items }
    return {
      key: 'pageCoverage',
      items: [
        {
          dailyComplete: d.dailyComplete,
          matchedPages: d.matchedPages,
          oneWindowOnlyCount: d.oneWindowOnlyCount,
          rowsAtLimit: d.rowsAtLimit,
          shortened: d.shortened,
          calendarChecked: d.calendar.checked,
        },
      ],
    }
  }
  if (r.id === 'site.bot-access' && record(d.http) && rows(d.http.rows)) {
    const pairs = new Map<string, number>()
    const source = d.http.source
    return {
      key: 'responses',
      items: d.http.rows.map((row, i) => {
        const key = JSON.stringify([row.agent, row.url])
        if (!pairs.has(key)) pairs.set(key, pairs.size + 1)
        const policy =
          row.allowed === null ? 'Unknown' : row.allowed ? 'Allowed' : 'Blocked'
        return {
          sourceRow: i + 1,
          pair: pairs.get(key),
          source,
          crawler: row.agent,
          status: row.status,
          policy,
          outcome: row.outcome,
          observedAt: row.observedAt,
          allowedButDenied: row.allowedButDenied ?? 'unknown',
          policySource: d.policySource,
          robotsStatus: d.robotsStatus,
        }
      }),
    }
  }
  if (r.id === 'keywords.serp-clusters') {
    if (d.mode === 'lexical' && rows(d.clusters)) {
      return {
        key: 'clusterMembers',
        items: d.clusters.flatMap((c) =>
          rows(c.members)
            ? c.members.map((m) => ({
                cluster: c.id,
                label: c.label,
                keyword: m.query,
                volume: m.volume,
                clusterVolume: c.volume,
                knownSubtotal: c.knownVolume,
                missingVolume: c.missingVolume,
                withoutTerms: c.withoutTerms,
              }))
            : [],
        ),
      }
    }
    if (d.mode === 'ranked' && rows(d.pairs)) {
      const owners = new Map<unknown, unknown>()
      if (rows(d.clusters))
        for (const c of d.clusters)
          if (rows(c.keywords))
            for (const k of c.keywords) owners.set(k.keyword, c.primary)
      return {
        key: 'overlapPairs',
        items: d.pairs.map((p) => ({
          left: p.left,
          right: p.right,
          match: d.match,
          threshold: d.threshold,
          exactShared: p.exactShared,
          pathShared: p.pathShared,
          qualifies: p.qualifies,
          pathOnly: p.pathOnly,
          leftPrimary: owners.get(p.left) ?? null,
          rightPrimary: owners.get(p.right) ?? null,
          exactPositions: p.exactPositions,
          pathPositions: p.pathPositions,
        })),
      }
    }
  }
  if (r.id === 'ai.citations' && rows(d.pages) && d.pages[0]?.matchScope) {
    const items = d.pages.map(
      ({
        key,
        timesCited,
        verifiedAnswers,
        ambiguousQuery,
        pathTrend,
        trend,
        aiReferralSessions,
        ...rest
      }) => ({
        key,
        timesCited,
        verifiedAnswers,
        ambiguousQuery,
        pathTrend,
        trend,
        aiReferralSessions,
        ...rest,
      }),
    )
    return { key: 'Citations by host and path', items }
  }
  if (r.id === 'site.hreflang' && d.crawlId && rows(d.pages))
    return { key: 'Saved alternate declarations', items: d.pages }
  if (r.id === 'site.canonicals' && d.crawlId && rows(d.pages))
    return { key: 'Canonical paths', items: d.pages }
  if (r.id === 'site.cwv-history' && record(d.sample)) {
    const analysis = d.analysis
    if (record(analysis) && rows(analysis.rows)) {
      const pages = rows(d.pages) ? d.pages : []
      return {
        key: 'Field readings by sampled URL',
        items: analysis.rows.map((row, i) => ({
          url: row.url,
          template: row.template,
          formFactor: d.formFactor,
          end: analysis.end,
          status: row.status,
          lcpMs: row.lcp,
          inpMs: row.inp,
          cls: row.cls,
          comparable: row.comparable,
          regressed: row.regressed,
          reason: pages[i]?.reason ?? null,
        })),
      }
    }
    if (rows(d.sample.selected))
      return {
        key: 'Offline CrUX selection',
        items: d.sample.selected.map((row) => ({
          ...row,
          formFactor: d.formFactor,
          mode: 'preview',
        })),
      }
  }
  if (
    r.id === 'issues.outcomes' &&
    rows(d.issues) &&
    (record(d.checkpointStatus) ||
      record(d.controlSummary) ||
      d.issues.some(
        (issue) =>
          issue.baselineSnapshot ||
          [issue.newCheckpoints, issue.checkpoints].some(
            (list) =>
              rows(list) &&
              list.some((cp) => record(cp.deployment) && cp.deployment.crawlId),
          ),
      ))
  ) {
    const items: Row[] = []
    for (const issue of d.issues) {
      const current = rows(issue.newCheckpoints)
      const points = current ? issue.newCheckpoints : issue.checkpoints
      if (!rows(points)) continue
      for (const cp of points) {
        const search = record(cp.search) ? cp.search : {}
        const control = record(search.control) ? search.control : {}
        const metric =
          search.metric === 'clicks' || search.metric === 'impressions'
            ? search.metric
            : ''
        const value = (m: unknown) => (record(m) && metric ? m[metric] : null)
        items.push({
          id: issue.id,
          day: cp.day,
          ...(issue.baselineSnapshot
            ? {
                deployment: record(cp.deployment) ? cp.deployment.status : null,
                sourceUrl: issue.sourceUrl,
                language: issue.language,
                declarationChannel: issue.declarationChannel,
                target: issue.target,
                baselineSnapshot: issue.baselineSnapshot,
              }
            : {}),
          metric,
          changePct: search.changePct,
          controlChangePct: control.changePct,
          differencePts: control.differencePts,
          controlVerdict: control.verdict,
          shippedAt: issue.shippedAt,
          computedAt: cp.computedAt,
          checkpoint: current ? 'new' : 'stored',
          pending: Boolean(cp.retry),
          deployment: record(cp.deployment) ? cp.deployment.status : null,
          deploymentDetail: record(cp.deployment) ? cp.deployment.detail : null,
          verificationCrawlId: record(cp.deployment)
            ? cp.deployment.crawlId
            : null,
          crawlCompletedAt: record(cp.deployment)
            ? cp.deployment.crawlCompletedAt
            : null,
          before: value(search.beforeTotals),
          after: value(search.afterTotals),
          verdict: search.verdict,
          yoyAdjustedPts: record(search.yearOverYear)
            ? search.yearOverYear.adjustedChangePts
            : null,
          controlStatus: control.status,
          controlBefore: value(control.beforeTotals),
          controlAfter: value(control.afterTotals),
          controlNote: control.note,
          controlUrls: control.urls,
          controlComputedAt: control.computedAt,
          searchNote: cp.searchNote,
          caveats: search.caveats,
          conversion: cp.conversion,
          ...(record(d.checkpointStatus)
            ? {
                ...checkpointColumns(d),
                checkpointMode: d.checkpointMode,
                eventScope: cp.eventScope,
              }
            : {}),
        })
      }
    }
    if (items.length)
      return {
        key: d.issues.some((i) => i.baselineSnapshot)
          ? 'Saved crawl checkpoints'
          : 'Search checkpoints and comparison pages',
        items,
      }
  }
  if (
    r.id === 'ai.visibility-score' &&
    record(d.review) &&
    Array.isArray(d.review.rows)
  ) {
    const review = d.review
    return {
      key: 'Independent answer review',
      columns: [
        'id',
        'snapshot',
        'seed',
        'requested',
        'provider',
        'model',
        'prompt',
        'sample',
        'excerpt',
        'excerptComplete',
        'mentioned',
        'cited',
      ],
      items: d.review.rows.filter(record).map((row) => ({
        ...row,
        snapshot: d.savedSnapshot,
        seed: review.seed,
        requested: review.requested,
        mentioned: null,
        cited: null,
      })),
    }
  }
  if (
    r.id === 'ai.competitor-gaps' &&
    record(d.commercial) &&
    rows(d.commercial.opportunities) &&
    d.promptBreakdown
  )
    return {
      key: 'Discovery and named comparisons by provider',
      items: d.commercial.opportunities.map((row) => ({
        ...row,
        ...traceColumns(d, row),
      })),
    }
  if (r.id === 'ai.visibility-score' && rows(d.scorecard)) {
    const groups = scopeRows(d)
    return {
      key: 'Text mentions and provider annotations',
      items: d.scorecard.flatMap((group) =>
        rows(group.entities)
          ? group.entities.map((entity) => ({
              provider: group.provider,
              name: entity.name,
              answers: entity.answers,
              nameMentions: entity.nameMentions,
              domainOnlyMentions: entity.domainOnlyMentions,
              mentions: entity.mentions,
              shareOfVoice: entity.shareOfVoice,
              ...entity,
              ...discoveryColumns(groups, group.provider, entity.name),
              mentionRule: d.mentionRule,
            }))
          : [],
      ),
    }
  }
  if (r.id === 'ai.prompt-run' && rows(d.answers) && d.mentionRule) {
    const questions = rows(d.prompts) ? d.prompts : []
    return {
      key: 'Brand evidence per attempt',
      items: d.answers.map((answer) => {
        const question = questions.find((q) => q.text === answer.prompt)
        const brand = record(answer.brand) ? answer.brand : {}
        const included =
          !answer.incomplete &&
          (answer.mode !== 'search' || answer.searchObserved === true)
        return {
          provider: answer.provider,
          sample: answer.sample,
          prompt: answer.prompt,
          included,
          mentioned: brand.mentioned,
          matchedBy: brand.matchedBy,
          position: brand.position,
          promptScope: question?.promptScope,
          namedEntities: question?.namedEntities,
          model: answer.model,
          mode: answer.mode,
          searchObserved: answer.searchObserved,
          queryTraceLimited:
            answer.mode === 'search' ? disclosedTrace(answer).limited : null,
          ...traceColumns(d, answer),
          mentionRule: d.mentionRule,
        }
      }),
    }
  }
  if (r.id === 'ai.prompt-changes' && rows(d.rates) && d.mentionRule) {
    return {
      key: 'Saved answer comparisons',
      items: d.rates.map((row) => ({
        provider: row.provider,
        prompt: row.prompt,
        comparable: row.comparable,
        samplesBefore: row.samplesBefore,
        samplesAfter: row.samplesAfter,
        mentionChange: record(row.mentionRate) ? row.mentionRate.delta : null,
        citationChange: record(row.citationRate)
          ? row.citationRate.delta
          : null,
        ...traceColumns(d, row),
        previousMentionRule: d.previousMentionRule,
        mentionRule: d.mentionRule,
        ...row,
      })),
    }
  }
  if (r.id === 'bing.backlinks' && record(d.evidenceCoverage)) {
    const e = d.evidenceCoverage
    const pages: Row[] = rows(d.topLinkedPages) ? d.topLinkedPages : [{}]
    const details = rows(d.targets) ? d.targets : []
    return {
      key: 'Bing link observations',
      items: pages.map((p) => {
        const target = details.find((t) => t.url === p.url)
        return {
          url: p.url ?? null,
          inboundLinks: p.inboundLinks ?? null,
          counts: e.counts,
          siteInboundLinks: e.siteInboundLinks,
          observedInboundLinks: e.observedInboundLinks,
          detailStatus:
            target?.detailStatus ?? (p.url ? 'not requested' : null),
          sampledLinks: target?.sampledLinks ?? null,
          countPage: target?.countPage ?? null,
          countRecord: target?.countRecord ?? null,
          siteUrl: d.siteUrl,
          coverage: r.coverage.status,
        }
      }),
    }
  }
  if (
    r.id === 'bing.index-check' &&
    rows(d.urls) &&
    record(d.evidenceCoverage)
  ) {
    const e = d.evidenceCoverage
    return {
      key: 'Bing URL observations',
      items: d.urls.map((row) => ({
        url: row.url,
        basis: row.basis,
        indexed: row.indexed,
        indexInclusion: e.indexInclusion,
        lastCrawled: row.lastCrawled,
        httpStatus: row.httpStatus,
        discovered: row.discovered,
        ...row,
        failedRequests: e.failed,
      })),
    }
  }
  if (r.id === 'ai.bing-citations' && rows(d.byPage) && record(d.rowEvidence)) {
    const w =
      record(d.pageWeeks) && rows(d.pageWeeks.rows) ? d.pageWeeks.rows : []
    // The most-cited and largest-loss lists are sorted separately. Do not
    // silently drop a losing page when it falls outside the volume table.
    const listed = new Set(d.byPage.map((row) => row.page))
    const extra = w
      .filter((row) => !listed.has(row.page))
      .map(({ page }) => ({ page, citations: null, share: null }))
    return {
      key: 'Microsoft citation export',
      items: [...d.byPage, ...extra].map((row) => {
        const week = w.find((item) => item.page === row.page)
        return {
          ...row,
          countBasis: d.countBasis,
          inPageRanking: listed.has(row.page),
          prior7: week?.prior7 ?? null,
          last7: week?.last7 ?? null,
          change: week?.change ?? null,
          priorDays: week?.priorDays ?? null,
          lastDays: week?.lastDays ?? null,
          coverage: r.coverage.status,
        }
      }),
    }
  }
  if (r.id === 'issues.list' && Array.isArray(d.reviews))
    return {
      key: 'reviews',
      items: d.reviews,
      columns: [
        'id',
        'at',
        'url',
        'before',
        'after',
        'previousCrawl',
        'currentCrawl',
        'hiddenDifference',
      ],
    }
  if (r.id === 'issues.next') {
    const picks = [
      d.today,
      ...(Array.isArray(d.alternates) ? d.alternates : []),
    ].filter(record)
    return {
      key: 'today and alternates',
      items: record(d.commercial)
        ? picks.map((p) => {
            const scope = record(d.commercial) ? d.commercial : {}
            const e = record(p.commercialEvidence) ? p.commercialEvidence : {}
            return {
              rank: p.rank,
              id: p.id,
              code: p.code,
              landingPath: e.landingPath,
              issuesOnPage: e.issuesOnPage,
              countOnce: e.countOnce,
              unit: e.unit,
              observed: e.observed,
              baseRank: e.baseRank,
              snapshot: scope.snapshot,
              metric: scope.metric,
              commercialRule: scope.reason,
              ...decisionColumns(
                record(scope.decision) ? scope.decision : undefined,
                p,
              ),
              ...(scope.metric === 'declining-pipeline'
                ? {
                    previousStartDate: record(scope.previousWindow)
                      ? scope.previousWindow.startDate
                      : undefined,
                    previousEndDate: record(scope.previousWindow)
                      ? scope.previousWindow.endDate
                      : undefined,
                    ...comparisonColumns(e.comparison),
                  }
                : {}),
              ...(record(scope.customerFit)
                ? {
                    qualifiedStage: scope.customerFit.qualifiedStage,
                    industryCount: scope.customerFit.industryCount,
                    fitFingerprint: scope.customerFit.fingerprint,
                  }
                : {}),
              weight: e.weight,
              weightedScore: e.weightedScore,
              startDate: e.startDate,
              endDate: e.endDate,
              ...p,
            }
          })
        : picks,
      columns: picks.length
        ? undefined
        : ['rank', 'id', 'code', 'change', 'verification'],
    }
  }
  if (
    r.id === 'reporting.progress' &&
    (rows(d.next) || record(d.checkpointStatus))
  ) {
    const context = weeklyColumns(d)
    return {
      key: 'next',
      items: rows(d.next)
        ? d.next.map((row) => ({ ...row, ...context }))
        : [context],
    }
  }
  if (r.id === 'analytics.conversions') {
    const key =
      d.mode === 'discovery'
        ? 'events'
        : d.summaryOnly === true
          ? 'byChannel'
          : 'rows'
    const entries = d[key]
    const context = {
      property: d.property,
      eventName: d.eventName,
      selectionSource: d.selectionSource,
      rankingScope: d.rankingScope,
      startDate: d.startDate,
      endDate: d.endDate,
      mode: d.mode,
      summaryOnly: d.summaryOnly,
      observed: d.observed,
      remembered: d.remembered,
      ...checkpointColumns(d),
      coverage: r.coverage.status,
      returnedRows: d.returnedRows,
      totalRows: d.rowCountKnown === true ? d.totalRows : null,
      rowCountKnown: d.rowCountKnown,
      countScope: d.countScope,
      truncated: d.truncated,
      thresholded: d.thresholded,
      sampled: d.sampled,
      groupedOther: d.groupedOther,
    }
    return rows(entries)
      ? { key, items: entries.map((entry) => ({ ...entry, ...context })) }
      : {
          key: 'summary',
          items: [{ ...context, shown: 0, count: null, keyEvents: null }],
        }
  }
  if (
    r.id === 'crm.organic-pipeline' &&
    record(d.exposureReview) &&
    rows(d.landingPages)
  ) {
    const window = record(d.window) ? d.window : {}
    const previousWindow = record(d.previousWindow) ? d.previousWindow : {}
    const rule = record(d.customerFit) ? d.customerFit : null
    return {
      key: 'Organic pipeline review by landing page',
      items: d.landingPages.map((row) => {
        const c = record(row.comparison) ? row.comparison : {}
        const current = record(c.current) ? c.current : {}
        const prior = record(c.previous) ? c.previous : {}
        const { comparison, ...landing } = row
        return {
          host: row.host,
          path: row.path,
          exposureStatus: c.status ?? 'outside organic cohort',
          observedPipeline: c.observedPipeline ?? null,
          currency: d.currency,
          previousClicks: prior.clicks,
          clicks: row.clicks,
          previousPosition: prior.position,
          position: current.position,
          previousImpressions: prior.impressions,
          impressions: current.impressions,
          previousVariants: prior.variants,
          variants: current.variants,
          exposureReason: c.reason,
          attribution: d.attribution,
          qualifiedStage: d.qualifiedStage,
          startDate: window.startDate,
          endDate: window.endDate,
          previousStartDate: previousWindow.startDate,
          previousEndDate: previousWindow.endDate,
          ...(rule
            ? {
                industryCount: rule.industryCount,
                fitFingerprint: rule.fingerprint,
              }
            : {}),
          ...landing,
        }
      }),
    }
  }
  if (
    (r.id === 'crm.organic-pipeline' || r.id === 'crm.ai-referral-pipeline') &&
    record(d.customerFit)
  ) {
    const rule = d.customerFit
    const key = r.id === 'crm.organic-pipeline' ? 'landingPages' : 'byAssistant'
    const groups = d[key]
    if (rows(groups) && groups.length)
      return {
        key,
        items: groups.map((row) => ({
          ...(key === 'landingPages'
            ? { host: row.host, path: row.path }
            : { assistant: row.assistant }),
          contacts: row.contacts,
          qualifiedIcp: row.qualifiedIcp,
          qualifiedIcpUnknown: row.qualifiedIcpUnknown,
          qualifiedStage: rule.qualifiedStage,
          industryCount: rule.industryCount,
          ...row,
          fitFingerprint: rule.fingerprint,
        })),
      }
  }
  if (r.id === 'search.ai-referrals' && record(d.selectedEvent)) {
    const event = d.selectedEvent
    const items: Row[] = []
    for (const period of ['current', 'previous']) {
      const stats = event[period]
      if (!record(stats)) continue
      const window = period === 'current' ? d.window : d.previousWindow
      const periodRows = rows(stats.byAssistant)
        ? stats.byAssistant
        : [{} as Row]
      for (const row of periodRows) {
        items.push({
          eventName: d.eventName,
          period,
          assistant: row.assistant ?? null,
          occurrences: row.count ?? null,
          channelCount: row.channelCount ?? null,
          referralCount: row.referralCount ?? null,
          coverage:
            stats.total == null
              ? 'unavailable'
              : Array.isArray(stats.gaps) && stats.gaps.length
                ? 'partial'
                : d.preliminary && period === 'current'
                  ? 'preliminary'
                  : 'observed',
          startDate: record(window) ? window.startDate : null,
          endDate: record(window) ? window.endDate : null,
        })
      }
    }
    if (items.length) return { key: 'selected event by assistant', items }
  }
  if (r.id === 'search.ai-referrals' && rows(d.byAssistant))
    return { key: 'byAssistant', items: d.byAssistant }
  for (const key of [
    'rows',
    'issues',
    'actions',
    'pages',
    'results',
    ...Object.keys(d),
  ]) {
    const items = d[key]
    if (rows(items)) return { key, items }
  }
  if (!r.findings.length) {
    const scalars = Object.fromEntries(
      Object.entries(d).filter(
        ([k, v]) =>
          k !== 'rendered' &&
          k !== 'renderedFormat' &&
          v !== undefined &&
          (v === null || typeof v !== 'object'),
      ),
    )
    if (Object.keys(scalars).length) return { key: 'summary', items: [scalars] }
  }
  return { key: 'findings', items: r.findings, columns: findingColumns }
}

/** Only the ledger produces a preformatted table. Old snapshots lack a
 * format tag. Parse and re-escape cells instead of emitting arbitrary text. */
function ledgerCsv(r: Report) {
  const d = fields(r)
  if (
    ![
      'project.profile',
      'project.baseline',
      'issues.sync',
      'issues.list',
      'issues.next',
      'issues.outcomes',
      'reporting.progress',
    ].includes(r.id) ||
    typeof d.rendered !== 'string' ||
    (d.renderedFormat !== undefined && d.renderedFormat !== 'csv')
  )
    return
  const header = d.rendered.split('\n', 1)[0] ?? ''
  if (!/^[A-Za-z][A-Za-z0-9]*(?:,[A-Za-z][A-Za-z0-9]*)+$/.test(header)) return
  try {
    const [columns, ...records] = parse(d.rendered) as string[][]
    if (!columns || new Set(columns).size !== columns.length) return
    return toCsv(
      records.map((row) =>
        Object.fromEntries(
          columns.map((key, i) => {
            const v = row[i] ?? ''
            const n = Number(v)
            return [
              key,
              /^-\d/.test(v) && Number.isFinite(n) && String(n) === v ? n : v,
            ]
          }),
        ),
      ),
      columns,
    )
  } catch (error) {
    if (error instanceof GwgError) throw error
    return
  }
}

/** Long form. One row per JSON leaf at its original pointer. Null, an
 * observed zero and an empty result must survive spreadsheet filtering. */
function evidenceCsv(report: Report) {
  const columns = [
    'reportId',
    'generatedAt',
    'coverage',
    'kind',
    'path',
    'valueType',
    'value',
  ]
  const context = {
    reportId: report.id,
    generatedAt: report.generatedAt,
    coverage: report.coverage.status,
  }
  const lines = [columns.join(',')]
  let bytes = Buffer.byteLength(lines[0] ?? '')
  const fail = () => {
    throw new GwgError(
      'OUTPUT_LIMIT',
      'Evidence CSV exceeds 2 MB. Export JSON or narrow the original report.',
    )
  }
  const add = (
    kind: string,
    path: string,
    valueType: string,
    value: unknown,
  ) => {
    const row = toCsv([{ ...context, kind, path, valueType, value }], columns)
    const line = row.slice(row.indexOf('\n') + 1)
    bytes += 1 + Buffer.byteLength(line)
    if (bytes > 2_000_000) fail()
    lines.push(line)
  }
  const visit = (kind: string, path: string, v: unknown, depth = 0): void => {
    if (v === undefined) return
    if (depth > 128 || path.length > 2_000_000) fail()
    if (v === null || typeof v !== 'object') {
      add(kind, path, v === null ? 'null' : typeof v, v)
      return
    }
    const entries = Object.entries(v).filter(([, item]) => item !== undefined)
    if (!entries.length)
      add(
        kind,
        path,
        Array.isArray(v) ? 'array' : 'object',
        Array.isArray(v) ? '[]' : '{}',
      )
    for (const [k, item] of entries)
      visit(
        kind,
        `${path}/${k.replaceAll('~', '~0').replaceAll('/', '~1')}`,
        item,
        depth + 1,
      )
  }
  add('scope', '/schemaVersion', 'number', report.schemaVersion)
  add('scope', '/coverage/status', 'string', report.coverage.status)
  const gaps = new Set(coverageGaps(report.coverage))
  for (const [i, reason] of report.coverage.reasons.entries()) {
    add(
      gaps.has(reason) ? 'limit' : 'method',
      `/coverage/reasons/${i}`,
      'string',
      reason,
    )
  }
  visit('finding', '/findings', report.findings)
  visit('data', '/data', report.data)
  return lines.join('\n')
}

const html = (input: string) =>
  input.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ] ?? c,
  )
const md = (input: string) =>
  html(input.replace(/[\p{Cc}\p{Cf}]/gu, ' ')).replace(
    /[\\`*_{}[\]()#!|~]/g,
    (c) => `\\${c}`,
  )
const title = (key: string) =>
  key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (s) => s.toUpperCase())
function highlights(value: Report) {
  const d = fields(value)
  const items: string[] = []
  if (value.id === 'search.ai-features' && record(d.pageExport)) {
    const e = d.pageExport
    items.push(
      'AI page export · ' +
        text(e.returned) +
        ' of ' +
        text(e.total) +
        ' rows · offset ' +
        text(e.offset) +
        (e.nextCursor
          ? ' · more rows, use pageExport.nextCursor'
          : ' · end of available rows'),
    )
  }
  if (
    (value.id === 'search.update-impact' ||
      value.id === 'search.update-winners-losers') &&
    record(d.calendar)
  ) {
    const events = rows(d.calendar.overlaps) ? d.calendar.overlaps : []
    items.push(
      [
        d.source ?? 'search-console',
        d.searchType,
        d.shortened ? 'shortened windows' : 'requested windows',
        d.dailyComplete
          ? 'daily coverage complete'
          : 'daily coverage incomplete',
        d.calendar.checked
          ? String(events.length) + ' overlapping events'
          : 'calendar unchecked',
      ].join(' · '),
    )
    if (record(d.windowComparison) && record(d.windowComparison.delta)) {
      const delta = d.windowComparison.delta
      items.push(
        'Change in clicks ' +
          text(delta.clicks) +
          ' · change in impressions ' +
          text(delta.impressions) +
          ' · CTR change in percentage points ' +
          text(delta.ctrPoints),
      )
    }
    for (const event of events.slice(0, 5))
      items.push(
        text(event.name) +
          ' · days before / during / after ' +
          [event.before, event.rollout, event.after].map(text).join(' / '),
      )
  }
  if (value.id === 'site.ai-bot-fetches' && record(d.httpEvidence)) {
    const h = d.httpEvidence
    items.push(
      `${text(d.evidence)} · ${text(h.requests)} sitemap GET responses · ${text(h.denied)} denials · denials on allowed paths: ${text(h.allowedButDenied)}`,
    )
  }
  if (
    value.id === 'site.bot-access' &&
    record(d.http) &&
    record(d.http.summary)
  ) {
    const h = d.http.summary
    items.push(
      `${text(d.http.source)} sample · ${text(h.observations)} HTTP responses across ${text(h.pairs)} pairs · ${text(h.denied)} denials · ${h.unknownPolicy ? 'Policy comparison unavailable' : `${text(h.allowedButDenied)} denials on allowed paths`} · ${text(h.mixedPairs)} mixed pairs`,
    )
  }
  for (const key of [
    'site',
    'property',
    'url',
    'domain',
    'project',
    'startDate',
    'endDate',
    'eventName',
    'countScope',
    'confidence',
    'nextStep',
    'conversionQuestion',
  ]) {
    const v = d[key]

    if ((typeof v === 'string' && v.trim()) || typeof v === 'number')
      items.push(`${title(key)}: ${v}`)
  }
  if (d.mentionRule) {
    items.push(`Mention rule · ${text(d.mentionRule)}`)
    if (d.mentionRule !== 'legacy')
      items.push(
        'A name in prose and a matching domain in one answer count once. Domain-only mentions indicate visible host text. Neither type proves a provider citation or visit.',
      )
  }
  if (!d.review && record(d.fanOut) && record(d.fanOut.summary)) {
    const s = d.fanOut.summary
    items.push(
      `Search wording · ${text(s.disclosed)} of ${text(s.observed)} complete answers with observed search disclosed terms. ${text(s.undisclosed)} undisclosed, ${text(s.limited)} limited traces. ${text(s.failed)} failed attempts, ${text(s.missing)} missing.`,
    )
    items.push(
      `Reported phrases · ${text(s.uniqueQueries)} distinct across the run. ${text(s.repeatedQueries)} repeats counted within provider and prompt groups, once per phrase per group. Unreported queries remain unknown.`,
    )
    if (value.id === 'ai.prompt-changes')
      items.push(
        'Compare disclosed query sets only where queryOverlap is present. Both groups require complete, matched samples with disclosed wording and no known truncation.',
      )
  }
  if (value.id === 'ai.citations') {
    const check = d.targetVerification
    if (record(check) && rows(check.perRun)) {
      items.push(`Verified exact target trend · ${text(check.trend)}`)
      for (const [i, run] of check.perRun.slice(-2).entries()) {
        items.push(
          'Run ' +
            text(Math.max(0, check.perRun.length - 2) + i + 1) +
            ' · ' +
            text(run.matched) +
            ' matched · ' +
            text(run.other) +
            ' other · ' +
            text(run.unresolved) +
            ' unresolved of ' +
            text(run.expected),
        )
      }
    }
    const join = d.referrals
    if (record(join) && rows(join.withheld))
      for (const entry of join.withheld.slice(0, 3))
        items.push(
          'Withheld GA4 path · ' +
            text(entry.key) +
            ' · ' +
            text(entry.observedPathSessions) +
            ' observed sessions · ' +
            text(entry.reason),
        )
  }
  if (value.id === 'crm.organic-pipeline' && record(d.exposureReview)) {
    const e = d.exposureReview
    items.push(
      `Organic search comparison · ${text(e.status)} · ${text(e.comparedPages)} of ${text(e.organicPages)} landing groups compared · ${text(e.exposedPages)} with fewer clicks, worse position and positive credit`,
      e.observedPipeline == null
        ? 'Qualified pipeline on declining pages is unavailable.'
        : `Qualified pipeline on declining pages · ${d.currency ? `${text(d.currency)} ` : ''}${text(e.observedPipeline)} across all compared pages before display limits.`,
      text(e.interpretation),
    )
    if (rows(d.rankingExposure))
      for (const row of d.rankingExposure.slice(0, 3))
        items.push(
          `${text(row.host)}${text(row.path)} · clicks ${text(row.previousClicks)} to ${text(row.clicks)} · position ${text(row.previousPosition)} to ${text(row.position)} · ${text(d.currency)} ${text(row.qualifiedOpenPipeline)} open`,
        )
    if (record(e.excluded))
      for (const [reason, count] of Object.entries(e.excluded))
        items.push(`${text(count)} excluded · ${reason}`)
  }
  if (value.id === 'site.hreflang' && d.crawlId) {
    items.push(
      `Saved crawl ${text(d.crawlId)} · ${text(d.pagesAnnotated)} annotated pages · ${text(d.sitemapUrlsAnnotated)} annotated sitemap URLs`,
      `All return checks ${text(d.returnCounts)}`,
      `${text(d.matched)} matching declarations · ${d.nextOffset == null ? 'last batch' : `next offset ${text(d.nextOffset)}`}`,
    )
  }
  if (value.id === 'site.cwv-history' && record(d.sample)) {
    items.push(
      `CrUX ${text(d.sample.mode)} · ${text(d.formFactor)} · ${text(d.requests)} of ${text(d.sample.maxRequests)} possible requests`,
    )
    if (record(d.analysis)) {
      if (rows(d.analysis.groups))
        for (const g of d.analysis.groups) {
          items.push(
            `${text(g.template)} · ${text(g.assessed)} of ${text(g.selected)} assessed · ${text(g.poor)} poor · ${text(g.needsImprovement)} need improvement`,
          )
        }
      if (rows(d.analysis.checks))
        for (const c of d.analysis.checks.slice(0, 3))
          items.push(
            `${text(c.metric)} outside good on ${text(c.affected)} of ${text(c.observed)} measured pages in ${text(c.template)}. Inspect ${text(c.exampleUrl)}. ${text(c.action)}`,
          )
    }
  }
  if (
    !d.review &&
    (value.id === 'ai.visibility-score' || value.id === 'ai.competitor-gaps') &&
    d.promptBreakdown
  ) {
    for (const g of scopeRows(d).filter(
      (g) => g.provider === 'all' && (g.planned || g.promptScope === 'neutral'),
    )) {
      items.push(
        `${text(g.promptScope)} questions · ${text(g.eligible)} of ${text(g.planned)} eligible answers · ${text(g.votes)} votes. ${!g.complete || !g.votes ? 'Share unavailable.' : 'Compare providers separately.'}`,
      )
    }
    items.push(
      'Neutral questions omit tracked names and domains. Only these can earn discovery points. Review named comparisons separately.',
    )
  }
  if (value.id === 'ai.visibility-score' && record(d.review)) {
    const review = d.review
    items.push(
      'Independent review · ' +
        text(review.selected) +
        ' selected from ' +
        text(review.eligible) +
        ' eligible answers',
    )
    for (const field of ['mentions', 'citations']) {
      const m = review[field]
      if (record(m))
        items.push(
          title(field) +
            ' · ' +
            text(m.compared) +
            ' compared, ' +
            text(m.agreements) +
            ' agreements, ' +
            text(m.disagreements) +
            ' disagreements, ' +
            text(m.unmeasured) +
            ' unmeasured, ' +
            text(m.missing) +
            ' missing, ' +
            text(m.abstained) +
            ' abstentions',
        )
    }
  }
  if (value.id === 'search.ai-referrals' && record(d.selectedEvent)) {
    const e = d.selectedEvent
    if (record(e.current) && record(e.previous))
      items.push(
        `Selected event occurrences · current ${text(e.current.total)} / previous ${text(e.previous.total)} / change ${text(e.change)}`,
      )
    for (const line of [e.scope, e.triggerCheck])
      if (typeof line === 'string') items.push(line)
  }
  if (
    (value.id === 'search.topic-map' || value.id === 'search.faq-brief') &&
    typeof d.sampleOnly === 'boolean'
  ) {
    const topics = value.id === 'search.topic-map'
    items.push(
      `Observed query and page pairs: ${text(d.observedRows)} / Sample only: ${text(d.sampleOnly)} / Hidden ${topics ? 'topics' : 'pages'}: ${text(d.hidden)} / ${topics ? 'Queries beyond the clustering cap: ' + text(d.omittedQueries) : 'Hidden questions on shown pages: ' + text(d.hiddenQuestions)}`,
    )
  }
  if (record(d.checkpointStatus) && value.id !== 'reporting.progress') {
    items.push(text(d.checkpointStatus.message))
    if (d.checkpointStatus.state === 'paused')
      items.push(text(d.checkpointStatus.nextStep))
    if (value.id === 'issues.outcomes')
      items.push(`Organic checks this run · ${text(d.checkpointMode)}`)
  }
  if (value.id === 'analytics.conversions') {
    if (d.rankingScope === 'matched-project')
      items.push(
        'The current project and event matched at capture. Daily ranking checks the saved scope and coverage again.',
      )
    else if (
      ['no-project', 'different-selection', 'selection-changed'].includes(
        String(d.rankingScope),
      )
    )
      items.push(
        'For daily ranking, confirm the saved project event and request a new full report with --project if authorized.',
      )
    items.push(
      `GA4 property ${text(d.property)} · ${text(d.startDate)} to ${text(d.endDate)} · ${d.mode === 'discovery' ? 'Event discovery, no selection' : text(d.eventName) + ' (' + text(d.selectionSource) + ')'} · ${text(d.countScope)}`,
    )
  }
  if (typeof d.summary === 'string')
    for (const line of d.summary.split(/\n+/)) if (line) items.push(line)
  if (value.id === 'ai.bing-citations' && record(d.rowEvidence)) {
    items.push(
      `Count basis: ${text(d.countBasis)} / Citation total: ${text(d.totalCitations)} / Pages with measured citations: ${text(d.citedPages)}`,
    )
    if (record(d.pageWeeks))
      items.push(
        `URLs with two full weeks: ${text(d.pageWeeks.comparable)} / Incomplete URLs: ${text(d.pageWeeks.incomplete)}`,
      )
  }
  for (const key of [
    'summary',
    'totals',
    'trafficScope',
    'pageVerification',
    ...(value.id.startsWith('bing.') ? ['evidenceCoverage'] : []),
  ]) {
    const v = d[key]
    if (!record(v)) continue
    const metrics = Object.entries(v)
      .filter(
        ([, x]) => x !== undefined && (x === null || typeof x !== 'object'),
      )
      .map(([k, x]) => `${title(k)}: ${text(x)}`)
    if (metrics.length) items.push(`${title(key)} · ${metrics.join(' / ')}`)
  }
  return items
}

function preview(value: Report, markdown: boolean) {
  const { key, items, columns } = mainTable(value)
  if (key === 'findings' || !items.length) return ''
  const sample = items.slice(0, 10)
  const names = columns ?? [
    ...new Set(sample.flatMap((row) => Object.keys(row))),
  ]
  const simple = names.filter((k) =>
    sample.some(
      (row) =>
        row[k] !== undefined && (row[k] === null || typeof row[k] !== 'object'),
    ),
  )
  const preferred = new Set(simple)
  const selected = [...simple, ...names.filter((k) => !preferred.has(k))].slice(
    0,
    7,
  )
  if (!selected.length) return ''
  const cell = (v: unknown) => {
    const s = text(v)
    return s.length > 160 ? `${s.slice(0, 157)}...` : s
  }
  const caption =
    title(key) +
    ' · ' +
    sample.length +
    ' of ' +
    items.length +
    ' rows. Selected fields only. See the JSON for full values.'
  const matrix = sample.map((row) =>
    selected.map((k) => (Object.hasOwn(row, k) ? cell(row[k]) : 'Unknown')),
  )
  if (markdown) {
    const line = (cells: string[]) => `| ${cells.map(md).join(' | ')} |`
    return [
      '## Table preview',
      md(caption),
      [
        line(selected),
        line(selected.map(() => '---')),
        ...matrix.map(line),
      ].join('\n'),
    ].join('\n\n')
  }
  return (
    '<h2>Table preview</h2><div class="scroll" role="region" aria-label="Report table" tabindex="0"><table><caption>' +
    html(caption) +
    '</caption><thead><tr>' +
    selected.map((k) => `<th scope="col">${html(k)}</th>`).join('') +
    '</tr></thead><tbody>' +
    matrix
      .map(
        (row) => `<tr>${row.map((s) => `<td>${html(s)}</td>`).join('')}</tr>`,
      )
      .join('') +
    '</tbody></table></div>'
  )
}

export function renderReport(value: Report, format: ExportFormat = 'json') {
  if (format === 'json') return encoded(value)
  if (format === 'evidence-csv') return evidenceCsv(value)
  if (format === 'csv') {
    const rendered = ledgerCsv(value)
    if (rendered !== undefined) return rendered
    const { items, columns } = mainTable(value)
    return toCsv(items, columns)
  }
  const groups = [
    { label: 'Coverage limits', lines: coverageGaps(value.coverage) },
    { label: 'Method notes', lines: value.coverage.notes ?? [] },
    { label: 'Report details', lines: highlights(value) },
  ].filter(({ lines }) => lines.length)
  if (format === 'markdown') {
    const observations = value.findings.map(
      (f) =>
        '- **' +
        md(f.severity) +
        ' / ' +
        md(f.code) +
        '** ' +
        md(f.observation) +
        '  \n  ' +
        md(f.url) +
        '  \n  Verify: ' +
        md(f.verify),
    )
    const fence = '`'.repeat(6)
    return [
      `# ${md(value.id)}`,
      `Generated: ${md(value.generatedAt)}`,
      `Coverage: ${md(value.coverage.status)}`,
      ...groups.map(
        ({ label, lines }) =>
          `## ${label}\n\n${lines.map((r) => `- ${md(r)}`).join('\n')}`,
      ),
      observations.length
        ? `## Observations\n\n${observations.join('\n')}`
        : '',
      preview(value, true),
      '## Full report',
      fence +
        'json\n' +
        encoded(value).replace(/`/g, '\\u0060') +
        '\n' +
        fence +
        '\n',
    ]
      .filter(Boolean)
      .join('\n\n')
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${html(value.id)} | GWG SEO</title><style>body{margin:3rem auto;padding:0 1rem;max-width:72rem;background:#f5f3ed;color:#1b1d19;font:17px/1.6 system-ui;overflow-wrap:anywhere}h1{letter-spacing:-.04em}small,pre,caption{font-family:monospace}pre{white-space:pre-wrap;overflow-wrap:anywhere;border-top:1px solid;padding-top:1rem}li{margin:.7rem 0}small,caption{color:#20753c}h2{border-top:1px solid;padding-top:1rem}.scroll{overflow:auto}table{border-collapse:collapse;font-size:.92em;width:100%}th,td,caption{text-align:left;vertical-align:top;padding:.5rem;border-bottom:1px solid #bbb}th,td{min-width:7rem}caption{caption-side:top;font-size:.85em}</style></head><body><small>GET WICKED GROWTH / SEO REPORT</small><h1>${html(value.id)}</h1><p>${html(value.generatedAt)} · Coverage: ${html(value.coverage.status)}</p>${groups.map(({ label, lines }) => `<h2>${label}</h2><ul>${lines.map((r) => `<li>${html(r)}</li>`).join('')}</ul>`).join('')}${value.findings.length ? `<h2>Observations</h2><ol>${value.findings.map((f) => `<li><strong>${html(f.severity)} / ${html(f.code)}</strong>: ${html(f.observation)}<br><small>${html(f.url)}</small><br>Verify: ${html(f.verify)}</li>`).join('')}</ol>` : ''}${preview(value, false)}<h2>Acquired evidence</h2><pre>${html(encoded(value.data))}</pre></body></html>`
}
