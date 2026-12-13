import { z } from 'zod'
import { GwgError, type Report, webUrl } from '../model.js'
import { isRedirectCitation, LLM_PROVIDERS } from '../providers/llm.js'
import {
  type Answer,
  citationEvidence,
  onDomain,
  sourceDomain,
  type VerifiedCitation,
} from './ai-evidence.js'
import { hostOf } from './ai-html.js'
import { MAX_CALLS, MAX_PROMPTS, type Research } from './ai-research.js'
import type { RunContext } from './shared.js'

function validUrl(url: string) {
  try {
    return typeof url === 'string' && !!webUrl(url)
  } catch {
    return false
  }
}

// A single ambiguous provider redirect can hide the domain being compared.
function attributable(answer: Answer) {
  const sources = answer.evidence?.citedSources
  return (
    Array.isArray(sources) &&
    sources.length <= 30 &&
    sources.every(
      (s) =>
        s &&
        validUrl(s.url) &&
        Number.isInteger(s.spans) &&
        s.spans > 0 &&
        (!isRedirectCitation(s.url) ||
          (typeof s.domain === 'string' &&
            /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(s.domain))),
    ) &&
    citationEvidence(answer)
  )
}

function confirmed(v: VerifiedCitation, domain: string, brand: string) {
  return (
    v &&
    Number.isInteger(v.status) &&
    v.status >= 200 &&
    v.status < 300 &&
    validUrl(v.finalUrl) &&
    onDomain(hostOf(v.finalUrl), brand) &&
    onDomain(hostOf(v.finalUrl), domain)
  )
}

/** Recount a single exact question from the saved provider evidence. Never
 * use answer text, summary flags, imported links or new URL requests. */
export async function reviewAnswers(
  snapshot: string,
  question: string,
  domains: string[],
  ctx: RunContext,
) {
  if (!ctx.store)
    throw new GwgError('STORE_UNAVAILABLE', 'Snapshots need local storage.')
  const saved = /^snapshot-[a-z0-9-]+$/i.test(snapshot)
    ? await ctx.store.read<Report<Research>>(snapshot)
    : undefined
  const run = saved?.data
  const repeats = run?.samples ?? 1
  if (
    saved?.schemaVersion !== 1 ||
    !['ai.prompt-run', 'ai.prompt-changes'].includes(saved.id) ||
    !z.iso.datetime({ offset: true }).safeParse(saved.generatedAt).success ||
    !['complete', 'partial', 'unavailable'].includes(saved.coverage?.status) ||
    !Array.isArray(run?.answers) ||
    run.answers.length > MAX_CALLS ||
    !Array.isArray(run.prompts) ||
    run.prompts.length > MAX_PROMPTS ||
    !Array.isArray(run.providers) ||
    run.providers.length > LLM_PROVIDERS.length ||
    !Number.isInteger(repeats) ||
    repeats < 1 ||
    repeats > 10
  )
    throw new GwgError(
      'SNAPSHOT_MISSING',
      'Select a saved ai.prompt-run or ai.prompt-changes result with its sampling schedule.',
    )

  const limitations: string[] = []
  const scheduled =
    !!question.trim() && run.prompts.some((p) => p?.text === question)
  const providers = LLM_PROVIDERS.filter(
    (p) =>
      run.providers.includes(p) &&
      !run.capture &&
      (run.mode === 'search' ||
        (run.mode === 'provider-default' &&
          ['gemini', 'perplexity'].includes(p))),
  )
  const rows = domains.map((domain) => ({
    domain,
    citedSamples: 0,
    verifiedSamples: 0,
  }))
  const expectedSamples = scheduled ? providers.length * repeats : 0
  const samples: { provider: string; sample: number; pointer: string }[] = []
  if (!scheduled)
    limitations.push(
      'No exact prompt match in this snapshot. Citation coverage is unknown.',
    )
  else if (!providers.length)
    limitations.push(
      'No scheduled provider search samples. Manual answers and model-only text cannot establish provider citations.',
    )
  else if (saved.coverage?.status === 'unavailable')
    limitations.push('The saved run reports unavailable coverage.')
  else {
    const brand = typeof run.brand?.domain === 'string' ? run.brand.domain : ''
    for (const provider of providers)
      for (let sample = 1; sample <= repeats; sample++) {
        const matching = run.answers.filter(
          (a) =>
            a?.prompt === question &&
            a.provider === provider &&
            (a.sample ?? 1) === sample,
        )
        const answer = matching[0]
        if (!answer || matching.length !== 1 || !attributable(answer)) continue
        samples.push({
          provider,
          sample,
          pointer: `/data/answers/${run.answers.indexOf(answer)}/evidence`,
        })
        const verified = answer.evidence?.verifiedCitations
        for (const row of rows) {
          const sources = answer.evidence?.citedSources.filter((s) =>
            onDomain(sourceDomain(s), row.domain),
          )
          if (!sources?.length) continue
          row.citedSamples++
          if (
            Array.isArray(verified) &&
            verified.length <= 30 &&
            verified.some(
              (v) =>
                confirmed(v, row.domain, brand) &&
                sources.some(
                  (s) => s.url === v.url && onDomain(sourceDomain(s), brand),
                ),
            )
          )
            row.verifiedSamples++
        }
      }
  }
  if (samples.length < expectedSamples)
    limitations.push(
      'Missing, duplicate, incomplete or unattributable samples were excluded. Treat the remaining counts as partial evidence.',
    )
  return {
    generatedAt: saved.generatedAt,
    method:
      'Counts cover complete provider search samples for this exact prompt. Zero counts can reflect missing evidence. Only brand destinations qualify for verification. A successful fetch establishes neither factual support nor referral traffic.',
    snapshotCoverage: saved.coverage.status,
    expectedSamples,
    matchedSamples: samples.length,
    samples,
    domains: rows,
    limitations,
  }
}
