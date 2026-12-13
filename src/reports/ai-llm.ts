import { z } from 'zod'
import {
  type Finding,
  failure,
  GwgError,
  type Report,
  report,
} from '../model.js'
import { analyzeCapture, captureField } from './ai-capture.js'
import {
  commercialRun,
  coverageOf,
  evidenceNotes,
  outreach,
  promptValues,
} from './ai-commercial.js'
import {
  type Answer,
  checkFact,
  citationEvidence,
  compareSampling,
  countableAnswer,
  type Entity,
  type Mention,
  samplingStats,
  sentencesMentioning,
  shareOfVoiceSpread,
} from './ai-evidence.js'
import {
  loadSnapshot,
  obtain,
  planResearch,
  type Research,
  researchFields,
  reviewMentions,
  runResearch,
  SAMPLE_NOTE,
  snapshotField,
  statsOf,
  unresolvedOverlap,
  validateSampleSlots,
} from './ai-research.js'
import { answerReview, reviewField } from './ai-review.js'
import { disclosedTrace } from './query-trace.js'
import { define, round } from './shared.js'

export type { Answer } from './ai-evidence.js'
export type { Research } from './ai-research.js'

function mentionFindings(r: Research) {
  const findings: Finding[] = []
  for (const row of statsOf(r)) {
    if (
      r.prompts.find((p) => p.text === row.prompt)?.promptScope !== 'neutral' ||
      row.samples !== (r.samples ?? 1)
    )
      continue
    if (row.brand.mentions > 0 && !row.brand.unstable) continue
    findings.push({
      code: row.brand.unstable ? 'brand-mention-varies' : 'brand-not-mentioned',
      severity: 'review',
      url: r.brand.domain ? `https://${r.brand.domain}/` : '',
      observation: `${row.provider} mentioned ${r.brand.name} in ${row.brand.mentions} of ${row.samples} complete answers for: ${row.prompt}`,
      verify:
        'Review answer excerpts and cited pages. Repeat the prompt before changing content.',
    })
  }
  return findings
}
const mentionResearch = define({
  id: 'ai.prompt-run',
  category: 'ai',
  requires: ['llm'],
  description:
    'Analyze captured answer text offline, or sample up to 25 prompts with OpenAI, Anthropic, Gemini and Perplexity. Set mode to search for web tools. Separate generated links, retrieval, citations, URL verification and query fan-out. Use estimateOnly before paid calls.',
  schema: z.strictObject({
    ...researchFields,
    capture: captureField,
    estimateOnly: z
      .boolean()
      .optional()
      .describe(
        'Return call counts and cost scenarios without contacting providers.',
      ),
  }),
  run: async (input, ctx) => {
    if (input.capture) {
      const { research, reasons } = analyzeCapture(
        { ...input, capture: input.capture },
        ctx.now ?? new Date(),
      )
      const result = report(
        'ai.prompt-run',
        { ...research, evidenceCoverage: coverageOf(research) },
        [SAMPLE_NOTE, ...reasons],
      )
      if (!research.answers.some(countableAnswer))
        result.coverage.status = 'unavailable'
      return result
    }
    if (input.estimateOnly) {
      const plan = planResearch(input, ctx, true)
      return report(
        'ai.prompt-run',
        {
          estimateOnly: true,
          estimatedCost: plan.estimate,
          prompts: plan.prompts,
          providers: plan.providers,
        },
        plan.reasons,
      )
    }
    const { research, reasons } = await runResearch(input, ctx)
    const result = report(
      'ai.prompt-run',
      research,
      [SAMPLE_NOTE, ...evidenceNotes, ...reasons],
      mentionFindings(research),
    )
    if (!research.answers.some(countableAnswer) && !research.googleAi?.length)
      result.coverage.status = 'unavailable'
    return result
  },
})

type Ref = { prompt: string; provider: string }
// Imported snapshots can retain a stale promptSetKey after edits.
function trackingIdentity(r: Research) {
  return JSON.stringify([
    r.brand.name,
    r.brand.domain,
    r.competitors.map((c) => JSON.stringify([c.name, c.domain])).sort(),
  ])
}
const promptObservations = define({
  id: 'ai.prompt-changes',
  category: 'ai',
  requires: ['llm', 'snapshots'],
  description:
    'Compare mention and citation rates against the nearest earlier matching prompt run. Save a fresh run or inspect a snapshot offline. Optionally label a deployment date for a before/after comparison.',
  schema: z.strictObject({
    ...researchFields,
    ...snapshotField,
    changedAt: z.iso
      .datetime({ offset: true })
      .optional()
      .describe('UTC or offset timestamp of a deployment to compare across.'),
  }),
  run: async (input, ctx) => {
    if (!ctx.store)
      throw new GwgError(
        'STORE_UNAVAILABLE',
        'This report needs local snapshot storage.',
      )
    if (
      !input.snapshot &&
      input.changedAt &&
      Date.parse(input.changedAt) > (ctx.now?.getTime() ?? Date.now())
    )
      throw new GwgError('INVALID_INPUT', 'Choose a deployment in the past.')
    const { research, reasons, generatedAt } = await obtain(input, ctx)
    const observedAt = research.capture?.observedAt ?? generatedAt
    const cutoff = Date.parse(input.changedAt ?? observedAt)
    if (cutoff > Date.parse(observedAt))
      throw new GwgError(
        'INVALID_INPUT',
        'The deployment must precede the selected run.',
      )
    let previousId = ''
    let previous: Research | undefined
    let latest = -Infinity
    const ids = (await ctx.store.ids('snapshot-')).sort().reverse()
    if (ids.length > 500)
      reasons.push('History scan limited to the latest 500 saved snapshots.')
    let skipped = 0
    for (const id of ids.slice(0, 500)) {
      if (id === input.snapshot) continue
      const saved = await ctx.store.read<Report<Research>>(id).catch(() => {
        skipped++
        return undefined
      })
      if (
        !saved ||
        !['ai.prompt-changes', 'ai.prompt-run'].includes(saved.id) ||
        !saved.data?.answers?.length ||
        saved.data.promptSetKey !== research.promptSetKey
      )
        continue
      let fanOut: Research['fanOut']
      try {
        fanOut = validateSampleSlots(saved.data)
        if (trackingIdentity(saved.data) !== trackingIdentity(research)) {
          skipped++
          continue
        }
      } catch {
        skipped++
        continue
      }
      const at = Date.parse(saved.data.capture?.observedAt ?? saved.generatedAt)
      if (
        at < cutoff &&
        at > latest &&
        saved.data.answers.some(countableAnswer)
      ) {
        previousId = id
        previous = { ...saved.data, fanOut }
        latest = at
      }
    }
    if (skipped)
      reasons.push(
        `${skipped} unreadable snapshots were skipped. Check saved schedules and tracked entity definitions.`,
      )
    const changes = {
      brandMentionGained: [] as Ref[],
      brandMentionLost: [] as Ref[],
      brandCitationGained: [] as Ref[],
      brandCitationLost: [] as Ref[],
      competitorMentionGained: [] as (Ref & { competitor: string })[],
      competitorMentionLost: [] as (Ref & { competitor: string })[],
      newPairs: 0,
      missingPairs: 0,
    }
    // Older snapshots may have counted unobserved searches as misses.
    if (previous) previous = reviewMentions(previous)
    const sameRule =
      previous?.mentionRule === research.mentionRule &&
      !unresolvedOverlap(research) &&
      (!previous || !unresolvedOverlap(previous))
    if (previous && !sameRule)
      reasons.push(
        'The saved runs used different mention rules or have unresolved overlapping names. Mention, position and competitor changes are withheld. Citation metadata is compared separately. Start a new baseline using the current rule.',
      )
    const before = previous
      ? samplingStats(previous.answers, previous.competitors, previous.brand)
      : []
    const after = samplingStats(
      research.answers,
      research.competitors,
      research.brand,
    )
    const rates = compareSampling(before, after).map((row) => {
      const group = (r: Research) =>
        r.answers.filter(
          (a) =>
            countableAnswer(a) &&
            a.prompt === row.prompt &&
            a.provider === row.provider,
        )
      const old = previous ? group(previous) : [],
        current = group(research)
      const expected = research.samples ?? 1
      const matched = (answers: Answer[]) =>
        answers.length === expected &&
        new Set(answers.map((a) => a.sample ?? 1)).size === expected
      const samplesComparable =
        matched(old) &&
        matched(current) &&
        new Set(
          [...old, ...current].map((a) => JSON.stringify([a.mode, a.model])),
        ).size === 1
      const comparable = samplesComparable && sameRule
      if (!comparable) {
        for (const change of [
          row.mentionRate,
          ...(samplesComparable
            ? []
            : [
                row.citationRate,
                row.retrievedRate,
                row.generatedLinkRate,
                row.verifiedRate,
              ]),
          row.meanPosition,
          ...Object.values(row.competitorMentionRate),
        ])
          change.delta = null
        row.largeObservedMove = false
      }
      // Only compare fully disclosed, like-for-like samples. These are
      // changes in returned query strings, not an inventory of tool calls.
      const completeTrace = (a: Answer) =>
        a.mode === 'search' &&
        a.searchObserved &&
        !disclosedTrace(a).limited &&
        !!a.queryFanOut?.length
      const disclosed = (answers: Answer[]) =>
        new Set(
          answers.flatMap((a) => disclosedTrace(a).queries.map(([q]) => q)),
        )
      let queryOverlap = null
      if (
        samplesComparable &&
        old.every(completeTrace) &&
        current.every(completeTrace)
      ) {
        const earlier = disclosed(old),
          later = disclosed(current)
        const shared = [...earlier].filter((q) => later.has(q)).length
        queryOverlap = {
          before: earlier.size,
          after: later.size,
          shared,
          onlyBefore: earlier.size - shared,
          onlyAfter: later.size - shared,
        }
      }
      const question = research.prompts.find((p) => p.text === row.prompt)
      return {
        ...row,
        queryOverlap,
        promptScope: question?.promptScope,
        namedEntities: question?.namedEntities,
        comparable,
        samplesComparable,
      }
    })
    if (rates.some((r) => !r.samplesComparable))
      reasons.push(
        'Deltas and gain/loss flags were withheld for incomplete or model-mismatched pairs. Inspect sample counts and the original runs.',
      )
    if (previous) {
      changes.newPairs = after.length - rates.length
      changes.missingPairs = before.length - rates.length
      for (const row of rates) {
        const ref = { prompt: row.prompt, provider: row.provider }
        if (!row.samplesComparable) continue
        const gained = (r: typeof row.mentionRate) =>
          r.before === 0 && !!r.after
        const lost = (r: typeof row.mentionRate) => !!r.before && r.after === 0
        if (gained(row.citationRate)) changes.brandCitationGained.push(ref)
        if (lost(row.citationRate)) changes.brandCitationLost.push(ref)
        if (!row.comparable) continue
        if (gained(row.mentionRate)) changes.brandMentionGained.push(ref)
        if (lost(row.mentionRate)) changes.brandMentionLost.push(ref)
        for (const [competitor, rate] of Object.entries(
          row.competitorMentionRate,
        )) {
          if (gained(rate))
            changes.competitorMentionGained.push({ ...ref, competitor })
          if (lost(rate))
            changes.competitorMentionLost.push({ ...ref, competitor })
        }
      }
    } else
      reasons.push(
        'No earlier matching baseline was found in the scanned history.',
      )
    reasons.push(
      'Gains and losses cross zero in fully sampled prompt/provider pairs. Large observed moves flag at least a 0.5 change across two stable groups of 3+ answers. A deployment date is context only. These observations do not establish causation or statistical significance.',
    )
    const findings: Finding[] = changes.brandMentionLost
      .filter((c) =>
        rates.some((r) => r.prompt === c.prompt && r.promptScope === 'neutral'),
      )
      .map((c) => ({
        code: 'brand-mention-lost',
        severity: 'review',
        url: research.brand.domain ? `https://${research.brand.domain}/` : '',
        observation: `${c.provider} mentioned ${research.brand.name} previously but not now for: ${c.prompt}`,
        verify:
          'Repeat the same schedule and compare sources before drawing conclusions.',
      }))
    const result = report(
      'ai.prompt-changes',
      {
        ...research,
        samplingStats: after,
        evidenceCoverage: coverageOf(research),
        previousCoverage: previous ? coverageOf(previous) : null,
        previousFanOut: previous?.fanOut?.summary ?? null,
        previousSnapshot: previousId,
        previousMentionRule: previous?.mentionRule ?? null,
        previousAt: previous ? new Date(latest).toISOString() : null,
        changedAt: input.changedAt,
        changes,
        rates,
        savedSnapshot: input.snapshot,
      },
      [SAMPLE_NOTE, ...evidenceNotes, ...reasons],
      findings,
    )
    result.generatedAt = generatedAt
    if (!research.answers.some(countableAnswer) && !research.googleAi?.length)
      result.coverage.status = 'unavailable'
    if (!input.snapshot)
      try {
        result.data.savedSnapshot = await ctx.store.save(result)
      } catch (error) {
        result.coverage.reasons.push(
          `Snapshot save failed (${failure(error).code}). Export this result before closing.`,
        )
      }
    return result
  },
})

function rates(
  research: Research,
  provider: string | null,
  e: Entity,
  pick: (a: Answer) => Mention | undefined,
) {
  const answers = research.answers.filter(
    (a) => provider === null || a.provider === provider,
  )
  const ms = answers.map(pick).filter((m): m is Mention => !!m)
  const mentioned = ms.filter((m) => m.mentioned)
  const splitKnown =
    research.mentionRule !== 'legacy' &&
    answers.length > 0 &&
    mentioned.every((m) => !!m.matchedBy)
  const positions = mentioned.flatMap((m) =>
    m.position === null ? [] : [m.position],
  )
  const attributed = answers.filter(citationEvidence)
  const citationAnswers = e.domain ? attributed.length : 0
  const measurable = citationAnswers > 0 && citationAnswers === answers.length
  const attributedMentions = attributed
    .map(pick)
    .filter((m): m is Mention => !!m?.cited)
  const citationPositions = attributedMentions.flatMap((m) =>
    m.citationPosition ? [m.citationPosition] : [],
  )
  return {
    name: e.name,
    answers: answers.length,
    mentions: mentioned.length,
    nameMentions: !splitKnown
      ? null
      : mentioned.filter(
          (m) => m.matchedBy === 'name' || m.matchedBy === 'both',
        ).length,
    domainOnlyMentions: !splitKnown
      ? null
      : mentioned.filter((m) => m.matchedBy === 'domain').length,
    mentionRate: answers.length
      ? round(mentioned.length / answers.length, 3)
      : null,
    citationAnswers,
    observedCitations:
      e.domain && citationAnswers ? attributedMentions.length : null,
    averageCitationPosition:
      e.domain && citationPositions.length
        ? round(
            citationPositions.reduce((x, y) => x + y, 0) /
              citationPositions.length,
            2,
          )
        : null,
    citations: measurable ? attributedMentions.length : null,
    citationRate: measurable
      ? round(ms.filter((m) => m.cited).length / answers.length, 3)
      : null,
    averagePosition: positions.length
      ? round(positions.reduce((a, b) => a + b, 0) / positions.length, 2)
      : null,
  }
}

const scorecard = define({
  id: 'ai.visibility-score',
  category: 'ai',
  requires: ['llm', 'snapshots'],
  description:
    'Share-of-voice scorecard from an ai.prompt-run run (new or saved): mention rate, citation rate, and mention and citation positions per provider. Use promptValues for business priorities or review for a seeded, offline answer check.',
  schema: z.strictObject({
    ...researchFields,
    ...snapshotField,
    promptValues,
    review: reviewField,
  }),
  run: async (input, ctx) => {
    const { review, ...request } = input
    if (
      review &&
      (!input.snapshot ||
        Object.keys(request).some(
          (k) => !['snapshot', 'promptValues'].includes(k),
        ))
    )
      throw new GwgError(
        'INVALID_INPUT',
        'Review one saved snapshot offline. Supply snapshot, review and optional promptValues only.',
      )
    const {
      raw,
      research,
      reasons,
      savedSnapshot,
      commercial,
      promptBreakdown,
      evidenceCoverage,
    } = await commercialRun(request, ctx)
    const checked =
      review && input.snapshot
        ? answerReview(raw, input.snapshot, review)
        : undefined
    if (checked) {
      reasons.push(
        'Review draws without replacement from eligible answers. Repeated wording can occur in different attempts. Inspect original records when excerpts are clipped or uncertain. Agreement compares supplied labels only. An attached citation does not establish source support, a verified fetch or a visit.',
      )
      if (checked.selected < checked.requested)
        reasons.push(
          'Fewer eligible answers than requested. All eligible slots are included.',
        )
      if (
        checked.labelsReceived &&
        (checked.mentions.compared < checked.selected ||
          checked.citations.compared < checked.selected)
      )
        reasons.push(
          'Some selected answers lack a decision or measurable evidence. Check compared, unmeasured, missing and abstained for each signal.',
        )
    }
    const entities = [research.brand, ...research.competitors]
    const pickFor = (e: Entity) => (a: Answer) =>
      e === research.brand ? a.brand : a.competitors[e.name]
    const scopes = [null, ...research.providers]
    const table = scopes.map((provider) => {
      const rows = entities.map((e) => rates(research, provider, e, pickFor(e)))
      const totalMentions = rows.reduce((n, r) => n + r.mentions, 0)
      return {
        provider: provider ?? 'all',
        entities: rows.map((r) => ({
          ...r,
          shareOfVoice: totalMentions
            ? round(r.mentions / totalMentions, 3)
            : null,
        })),
      }
    })
    const discovery = promptBreakdown.groups[0]
    const overall = discovery?.complete ? discovery.entities : []
    const brandRow = overall[0]
    const findings: Finding[] = []
    const leader = [...overall].sort((a, b) => b.mentions - a.mentions)[0]
    if (
      brandRow &&
      leader &&
      leader !== brandRow &&
      leader.mentions > brandRow.mentions
    )
      findings.push({
        code: 'share-of-voice-behind',
        severity: 'review',
        url: research.brand.domain ? `https://${research.brand.domain}/` : '',
        observation: `${leader.name} was mentioned in ${leader.mentions} answers vs ${brandRow.mentions} for ${brandRow.name} across ${discovery?.eligible} answers to questions without a tracked name or domain.`,
        verify:
          'Run ai.competitor-gaps to see which prompts and cited sources favour the competitor. Repeat runs before drawing conclusions.',
      })
    const result = report(
      'ai.visibility-score',
      {
        brand: research.brand,
        promptSetKey: research.promptSetKey,
        mentionRule: research.mentionRule,
        ...(research.capture ? { capture: research.capture } : {}),
        savedSnapshot,
        failures: research.failures,
        estimatedCost: input.snapshot ? undefined : research.estimatedCost,
        ...(!savedSnapshot ? { answerEvidence: raw.answers } : {}),
        prompts: research.prompts.length,
        answers: research.answers.length,
        commercial,
        promptBreakdown,
        fanOut: raw.fanOut,
        evidenceCoverage,
        ...(raw.pageVerification
          ? { pageVerification: raw.pageVerification }
          : {}),
        scorecard: table,
        ...(checked ? { review: checked } : {}),
        spread: shareOfVoiceSpread(
          research.answers,
          research.brand,
          research.competitors,
        ),
      },
      [
        SAMPLE_NOTE,
        ...reasons,
        'Share of voice counts each tracked entity once per complete answer. Position is order among tracked names. Missing domain or search evidence can prevent a citation rate.',
      ],
      findings,
    )
    if (!research.answers.length) result.coverage.status = 'unavailable'
    return result
  },
})

const geoGaps = define({
  id: 'ai.competitor-gaps',
  category: 'ai',
  requires: ['llm', 'snapshots'],
  description:
    'From an ai.prompt-run run (new or saved), list prompts where competitors are mentioned or cited but the brand is not, with cited sources to review. Supply promptValues for business priorities and separate mention and citation gaps.',
  schema: z.strictObject({ ...researchFields, ...snapshotField, promptValues }),
  run: async (input, ctx) => {
    const {
      raw,
      research,
      reasons,
      savedSnapshot,
      commercial,
      promptBreakdown,
      evidenceCoverage,
    } = await commercialRun(input, ctx)
    const pairs = new Map(
      commercial.opportunities.map((row, index) => [
        JSON.stringify([row.prompt, row.provider]),
        { ...row, index },
      ]),
    )
    const gaps = research.answers
      .filter(
        (a) => !a.brand.mentioned && !(citationEvidence(a) && a.brand.cited),
      )
      .map((a) => {
        const pair = pairs.get(JSON.stringify([a.prompt, a.provider]))
        const winners = Object.entries(a.competitors)
          .filter(([, m]) => m.mentioned || (citationEvidence(a) && m.cited))
          .map(([name, m]) => ({
            name,
            mentioned: m.mentioned,
            cited: research.capture ? null : citationEvidence(a) && m.cited,
            position: m.position,
          }))
        return {
          prompt: a.prompt,
          promptScope: pair?.promptScope,
          namedEntities: pair?.namedEntities,
          complete: pair?.complete,
          provider: a.provider,
          model: a.model,
          sample: a.sample,
          competitors: winners,
          citationEvidenceAvailable: citationEvidence(a),
          citedDomains: citationEvidence(a) ? a.citedDomains : [],
          citations: citationEvidence(a) ? a.citations : [],
        }
      })
      .filter((g) => g.competitors.length)
      .sort(
        (a, b) =>
          Number(a.promptScope !== 'neutral') -
            Number(b.promptScope !== 'neutral') ||
          b.competitors.length - a.competitors.length ||
          a.prompt.localeCompare(b.prompt) ||
          a.provider.localeCompare(b.provider),
      )
    const sources = outreach(research)
    if (commercial.weightedPrompts)
      gaps.sort(
        (a, b) =>
          (pairs.get(JSON.stringify([a.prompt, a.provider]))?.index ??
            Infinity) -
          (pairs.get(JSON.stringify([b.prompt, b.provider]))?.index ??
            Infinity),
      )
    const findings: Finding[] = gaps
      .filter((g) => g.complete && g.promptScope === 'neutral')
      .slice(0, 25)
      .map((g) => ({
        code: 'geo-gap',
        severity: 'review' as const,
        url: research.brand.domain ? `https://${research.brand.domain}/` : '',
        observation: `${g.provider} returned ${g.competitors.map((c) => (c.mentioned ? c.name : `${c.name} (citation only)`)).join(', ')}. No text mention of ${research.brand.name} in sample ${g.sample ?? 1} for: ${g.prompt}`,
        verify: g.citedDomains.length
          ? `Read the cited sources (${g.citedDomains.slice(0, 5).join(', ')}) and check the claims. Repeat the prompt before proposing a correction.`
          : 'Inspect the original text. No attributable citation set was available. Repeat the prompt with observed search before considering outreach.',
      }))
    const result = report(
      'ai.competitor-gaps',
      {
        brand: research.brand,
        promptSetKey: research.promptSetKey,
        mentionRule: research.mentionRule,
        ...(research.capture ? { capture: research.capture } : {}),
        savedSnapshot,
        failures: research.failures,
        estimatedCost: input.snapshot ? undefined : research.estimatedCost,
        ...(!savedSnapshot ? { answerEvidence: raw.answers } : {}),
        answers: research.answers.length,
        commercial,
        promptBreakdown,
        fanOut: raw.fanOut,
        evidenceCoverage,
        gaps,
        citedSources: sources,
      },
      [
        SAMPLE_NOTE,
        ...reasons,
        'Source counts include one vote per domain per answer showing a competitor-only mention or citation gap. Examples show the first citation position and a direct URL without query or fragment when available. Provider metadata can be wrong. Check domain ownership and verify article relevance manually before outreach. Only supplied domains and their subdomains are excluded.',
      ],
      findings,
    )
    if (!research.answers.length) result.coverage.status = 'unavailable'
    return result
  },
})

const factCheck = define({
  id: 'ai.fact-check',
  category: 'ai',
  requires: ['snapshots'],
  description:
    'Compare brand sentences in a saved AI run with supplied facts offline. Flag numeric mismatches and quote the evidence for human review.',
  schema: z.strictObject({
    snapshot: snapshotField.snapshot.unwrap(),
    facts: z
      .array(
        z.strictObject({
          claim: z.string().trim().min(1).max(200),
          correct: z.string().trim().min(1).max(200),
          keywords: z
            .array(z.string().trim().min(1).max(80))
            .min(1)
            .max(10)
            .optional(),
          source: z
            .string()
            .max(1024)
            .optional()
            .describe('A reference for human review. It is never fetched.'),
        }),
      )
      .min(1)
      .max(20),
  }),
  run: async (input, ctx) => {
    const {
      data: r,
      generatedAt,
      coverage,
    } = await loadSnapshot(input.snapshot, ctx)
    const reasons = [
      ...(r.capture || r.mentionRule === 'legacy' || unresolvedOverlap(r)
        ? coverage.reasons
        : []),
      'Checks compare your supplied values with up to ten captured brand sentences per complete answer. Keywords select candidate sentences. Review quoted context, currency, units, negation, time and plans. A mismatch is a lead for review. It does not prove a hallucination.',
    ]
    const answers = unresolvedOverlap(r)
      ? []
      : r.answers.filter((a) => !a.incomplete)
    if (answers.some((a) => !a.brandSentences))
      reasons.push(
        'Older snapshots store excerpts only. Claims outside them cannot be checked.',
      )
    const findings: Finding[] = []
    const rows = input.facts.map((fact) => {
      const counts: Record<string, number> = {}
      const evidence = []
      for (const a of answers) {
        const check = checkFact(
          a.brandSentences ??
            sentencesMentioning(a.excerpt, r.brand, 10, r.competitors),
          fact,
          r.brand,
          a.brand.mentioned,
          r.competitors,
        )
        counts[check.verdict] = (counts[check.verdict] ?? 0) + 1
        if (check.verdict === 'contradicted' || check.verdict === 'mixed') {
          if (findings.length < 30)
            findings.push({
              code: 'possible-fact-mismatch',
              severity: 'review',
              url: r.brand.domain ? `https://${r.brand.domain}/` : '',
              observation: `${a.provider}, sample ${a.sample ?? 1}, ${fact.claim}. Expected ${fact.correct}. Check: ${check.sentences.find((s) => s.verdict === 'contradicts')?.sentence ?? a.excerpt}`,
              verify:
                'Compare the original sentence against your dated reference. Check plan, units and currency before acting.',
            })
        }
        if (check.sentences.length)
          evidence.push({
            prompt: a.prompt,
            provider: a.provider,
            sample: a.sample ?? 1,
            ...check,
          })
      }
      evidence.sort(
        (a, b) =>
          Number(['mixed', 'contradicted'].includes(b.verdict)) -
          Number(['mixed', 'contradicted'].includes(a.verdict)),
      )
      return {
        fact,
        counts,
        evidence: evidence.slice(0, 5),
        omitted: evidence.length - Math.min(5, evidence.length),
      }
    })
    const result = report(
      'ai.fact-check',
      {
        snapshot: input.snapshot,
        generatedAt,
        brand: r.brand,
        mentionRule: r.mentionRule,
        ...(r.capture ? { capture: r.capture } : {}),
        answers: answers.length,
        rows,
      },
      reasons,
      findings,
    )
    if (!answers.length) result.coverage.status = 'unavailable'
    return result
  },
})
export const llmReports = [
  mentionResearch,
  promptObservations,
  scorecard,
  geoGaps,
  factCheck,
]
