import { classifyQuery } from './deep-search-classify.js'
import { cmp, tokens } from './search-lib.js'
import { round } from './shared.js'

/*
 * Pure analysis behind search.faq-brief: no network, file or credential
 * access. It turns question-shaped, long and AI-agent queries a page already
 * receives into a short FAQ brief, and checks extracted page text for answers.
 */

export type FaqRow = {
  query: string
  page: string
  clicks: number
  impressions: number
  position: number
}
export type FaqOptions = {
  /** Pages to brief, by question impressions (default 10). */
  pages?: number
  /** Questions kept per page after de-duplication (default 15). */
  questionsPerPage?: number
  /** Impressions a de-duplicated question needs to be kept (default 5). */
  minImpressions?: number
  /** Token overlap (Jaccard) at which two queries count as one question (default 0.6). */
  overlap?: number
}
export type QueryKind = 'question' | 'agent' | 'long'

const QUESTION =
  /^(what|which|how|why|who|whom|whose|when|where|is|are|was|were|does|do|did|can|could|should|would|will|has|have)\b/

/** Why a query belongs in an FAQ brief, or an empty list if it does not. */
export function questionKinds(
  query: string,
  metrics: { clicks?: number; impressions?: number } = {},
) {
  const q = query.trim().toLowerCase()
  const words = q.split(/\s+/).filter(Boolean).length
  const kinds: QueryKind[] = []
  if (words >= 3 && (QUESTION.test(q) || q.endsWith('?')))
    kinds.push('question')
  const verdict = classifyQuery(query, metrics)
  if (verdict.audience === 'agent') kinds.push('agent')
  if (words >= 7) kinds.push('long')
  return { kinds, audience: verdict.audience, score: verdict.score }
}

const OPERATORS =
  /(^|\s)(site|intitle|inurl|intext|filetype|allintitle|related):\S+/g
const LEAD_IN =
  /^(?:(?:can|could|would) you|please|i need to know|i want to know|i need|i want|help me|tell me)\s+/

/** Rewrite a search query as an FAQ question a page could answer under an H2/H3. */
export function suggestFaqQuestion(query: string) {
  let s = query
    .toLowerCase()
    .replace(OPERATORS, ' ')
    .replace(/"/g, ' ')
    .replace(/(^|\s)-\w\S*/g, ' ')
    .replace(/\bplease\b/g, ' ')
    .replace(/[?.!,;:]+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
  for (let i = 0; i < 3; i++) s = s.replace(LEAD_IN, '')
  s = s.replace(/^(?:to|me|and)\s+/, '')
  const howTo = /^how to (.+)$/.exec(s)
  const compare = /^(?:compare|comparison of|comparing)\s+(.+)$/.exec(s)
  const list =
    /^(?:list|give|show|find|recommend|identify|provide|suggest|name)(?:\s+me)?(?:\s+(?:a list of|a few|some|all))?\s+(.+)$/.exec(
      s,
    )
  const explain =
    /^(?:explain|describe|summari[sz]e|overview of|define)\s+(.+)$/.exec(s)
  const versus = /^(.+?)\s+(?:vs\.?|versus)\s+(.+)$/.exec(s)
  let out: string
  if (howTo) out = `how do you ${howTo[1]}`
  else if (QUESTION.test(s)) out = s
  else if (compare) out = `how do ${compare[1]} compare`
  else if (list) {
    const rest = list[1] ?? ''
    out = /^(best|top|leading|most)\b/.test(rest)
      ? `what are the ${rest}`
      : `what are ${rest}`
  } else if (explain) out = `what is ${explain[1]}`
  else if (versus)
    out = `what is the difference between ${versus[1]} and ${versus[2]}`
  else out = `what should you know about ${s}`
  out = out.replace(/\s+/g, ' ').trim().slice(0, 158)
  return `${out.charAt(0).toUpperCase()}${out.slice(1)}?`
}

function similar(a: string[], b: string[], overlap: number) {
  if (!a.length || !b.length) return false
  const sb = new Set(b)
  const shared = a.filter((t) => sb.has(t)).length
  const union = new Set([...a, ...b]).size
  if (shared / union >= overlap) return true
  // A short question fully contained in a longer one is the same question.
  const small = Math.min(a.length, b.length)
  return small >= 3 && shared === small
}

export type FaqQuestion = {
  question: string
  suggested: string
  kinds: QueryKind[]
  audience: { human: number; agent: number; uncertain: number }
  impressions: number
  clicks: number
  position: number
  keyTokens: string[]
  variants: string[]
}
export type FaqPage = {
  page: string
  impressions: number
  questionImpressions: number
  eligibleQuestions: number
  hiddenQuestions: number
  questions: FaqQuestion[]
}

/** Group a page's question-shaped queries into de-duplicated FAQ questions. */
export function buildFaqBrief(rows: FaqRow[], options: FaqOptions = {}) {
  const maxPages = options.pages ?? 10
  const perPage = options.questionsPerPage ?? 15
  const minImpr = options.minImpressions ?? 5
  const overlap = options.overlap ?? 0.6
  // Classify each query once, on its site-wide metrics.
  const queryTotals = new Map<string, { clicks: number; impressions: number }>()
  for (const r of rows) {
    const t = queryTotals.get(r.query) ?? { clicks: 0, impressions: 0 }
    t.clicks += r.clicks
    t.impressions += r.impressions
    queryTotals.set(r.query, t)
  }
  const kindsOf = new Map(
    [...queryTotals].map(([q, m]) => [q, questionKinds(q, m)]),
  )
  const byPage = new Map<string, { impressions: number; rows: FaqRow[] }>()
  for (const r of rows) {
    if (!r.page) continue
    const p = byPage.get(r.page) ?? { impressions: 0, rows: [] }
    p.impressions += r.impressions
    if (kindsOf.get(r.query)?.kinds.length) p.rows.push(r)
    byPage.set(r.page, p)
  }
  let candidateQueries = 0
  const pages: FaqPage[] = []
  for (const [page, p] of byPage) {
    candidateQueries += p.rows.length
    const sorted = [...p.rows].sort(
      (a, b) => b.impressions - a.impressions || cmp(a.query, b.query),
    )
    const clusters: {
      rep: FaqRow
      keys: string[]
      rows: FaqRow[]
    }[] = []
    for (const r of sorted) {
      const keys = tokens(r.query)
      if (!keys.length) continue
      const home = clusters.find((c) => similar(c.keys, keys, overlap))
      if (home) home.rows.push(r)
      else clusters.push({ rep: r, keys, rows: [r] })
    }
    const questions = clusters
      .map((c) => {
        const impressions = c.rows.reduce((s, r) => s + r.impressions, 0)
        const weighted = c.rows.reduce(
          (s, r) => s + r.position * r.impressions,
          0,
        )
        const audience = { human: 0, agent: 0, uncertain: 0 }
        const kinds = new Set<QueryKind>()
        for (const r of c.rows) {
          const k = kindsOf.get(r.query)
          if (!k) continue
          audience[k.audience]++
          for (const x of k.kinds) kinds.add(x)
        }
        return {
          question: c.rep.query.slice(0, 300),
          suggested: suggestFaqQuestion(c.rep.query),
          kinds: (['question', 'agent', 'long'] as QueryKind[]).filter((k) =>
            kinds.has(k),
          ),
          audience,
          impressions: round(impressions),
          clicks: round(c.rows.reduce((s, r) => s + r.clicks, 0)),
          position: round(impressions ? weighted / impressions : 0, 1),
          keyTokens: c.keys,
          variants: c.rows.slice(1, 11).map((r) => r.query.slice(0, 300)),
        }
      })
      .filter((q) => q.impressions >= minImpr)
      .sort(
        (a, b) => b.impressions - a.impressions || cmp(a.question, b.question),
      )
    if (!questions.length) continue
    pages.push({
      page,
      impressions: round(p.impressions),
      questionImpressions: round(
        questions.reduce((s, q) => s + q.impressions, 0),
      ),
      eligibleQuestions: questions.length,
      hiddenQuestions: Math.max(0, questions.length - perPage),
      questions: questions.slice(0, perPage),
    })
  }
  pages.sort(
    (a, b) =>
      b.questionImpressions - a.questionImpressions || cmp(a.page, b.page),
  )
  return {
    pages: pages.slice(0, maxPages),
    pagesWithQuestions: pages.length,
    candidateQueries,
    queries: queryTotals.size,
  }
}

export type PageText = { headings: string[]; paragraphs: string[] }
export type AnswerCheck = {
  answered: boolean
  matchedIn: 'heading' | 'paragraph' | null
  matchedText: string
  missingTokens: string[]
}

/**
 * Does one H2/H3 or one paragraph contain the question's key tokens? Up to two
 * key tokens must all match; longer questions need three quarters of them.
 * Literal after stemming: synonyms are not matched.
 */
export function checkAnswer(keyTokens: string[], page: PageText): AnswerCheck {
  const need =
    keyTokens.length <= 2
      ? keyTokens.length
      : Math.ceil(keyTokens.length * 0.75)
  let best: { n: number; where: 'heading' | 'paragraph'; text: string } = {
    n: -1,
    where: 'heading',
    text: '',
  }
  let bestMissing = keyTokens
  const scan = (list: string[], where: 'heading' | 'paragraph') => {
    for (const t of list) {
      const have = new Set(tokens(t))
      const n = keyTokens.filter((k) => have.has(k)).length
      if (n > best.n) {
        best = { n, where, text: t }
        bestMissing = keyTokens.filter((k) => !have.has(k))
      }
    }
  }
  scan(page.headings, 'heading')
  scan(page.paragraphs, 'paragraph')
  const answered = keyTokens.length > 0 && best.n >= need
  return {
    answered,
    matchedIn: answered ? best.where : null,
    matchedText: answered ? best.text.slice(0, 160) : '',
    missingTokens: bestMissing,
  }
}
