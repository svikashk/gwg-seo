import {
  authorOf,
  datesOf,
  editorialPage,
  hostOf,
  type ParsedPage,
  QUESTION,
  text,
  visibleAuthor,
} from './ai-html.js'

/*
 * GWG citation-readiness rubric: how easy a page is to quote in an AI answer.
 * Works on a parsed page (no network), scoring page-level checks and ranking
 * individual passages by how well they stand alone as a quoted answer.
 */

export type ReadinessCheck = {
  check: string
  weight: number
  pass: boolean
  evidence: string
  fix: string
}

/** Weights sum to 100. */
export const READINESS_WEIGHTS: Record<string, number> = {
  'answer-first': 20,
  'question-headings': 15,
  'named-sources': 15,
  'specific-numbers': 10,
  'short-paragraphs': 10,
  'lists-or-tables': 10,
  definition: 10,
  'visible-author': 5,
  'visible-date': 5,
}

const FIX: Record<string, string> = {
  'answer-first':
    'Open with a 1-3 sentence direct answer (under 80 words) right after the H1, before any story or preamble.',
  'question-headings':
    'Rewrite key H2/H3s as the questions readers ask, each followed by a short answer.',
  'named-sources':
    'Name your sources and link to them (studies, docs, official pages) where claims rely on them.',
  'specific-numbers':
    'Add concrete numbers, dates and quantities instead of vague words like "many" or "recently".',
  'short-paragraphs':
    'Split long paragraphs so each one makes a single point in 80 words or fewer.',
  'lists-or-tables':
    'Present steps, options or comparisons as a list or table.',
  definition:
    'Add one plain definition sentence early on ("X is a ... that ...").',
  'visible-author':
    'Show a byline with the author or reviewer name on the page.',
  'visible-date':
    'Show the published or last-updated date on the page, not only in markup.',
}

// An abbreviation or second name may sit between the term and the verb:
// "Answer engine optimization (AEO) is the ...", "Customer acquisition cost, or CAC, is the ...".
const DEFINITION =
  /^(?!(?:it|this|that|there|here|he|she|they|what|which|who)\s)(?:(?:a|an|the)\s+)?[\p{L}\p{N}][\p{L}\p{N}\s'’&./®™-]{0,60}?(?:\s?\([^()]{1,80}\)[\p{L}\p{N}\s'’&./®™-]{0,40}?|,\s(?:or|also\s(?:called|known\sas))\s[^,.;:]{1,60},)?\s(?:(?:is|are|refers to|means)\s(?:a|an|the|one|any|when|how)\b|stands for\s)/iu
// Openers that start an ordinary sentence. Case matters: "IF" and "SO" can be terms.
const NOT_A_TERM =
  /^(?:[Aa]ll|[Aa]nd|[Aa]nother|[Aa]lthough|[Bb]ecause|[Bb]oth|[Bb]ut|[Ee]ach|[Ee]ven|[Ee]very|[Hh]er|[Hh]is|[Ii]f|[Ii]ts|[Mm]any|[Mm]ost|[Mm]y|[Oo]ne of|[Oo]r|[Oo]ur|[Ss]o|[Ss]ome|[Tt]heir|[Tt]hese|[Tt]hose|[Ww]e|[Ww]hen|[Ww]hile|[Yy]ou|[Yy]our)\s/
const defines = (s: string) => DEFINITION.test(s) && !NOT_A_TERM.test(s)
const NUMBER =
  /(?:[$€£¥₹]\s?\d|\d[\d,.]*\s?(?:%|percent|x\b|ms\b|kb\b|mb\b|gb\b|hours?|days?|weeks?|months?|years?|minutes?|seconds?|users?|people|pages?)|\b(?:19|20)\d{2}\b|\b\d{2,}(?:[.,]\d+)?\b)/i
const VISIBLE_DATE =
  /\b(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}|\d{4}-\d{2}-\d{2})\b/i
const SOURCE_PHRASE =
  /\b(?:according to|source:|sources:|data from|reported by|published by|cited in)\s+\S/i
const DANGLING =
  /^(?:this|that|these|those|it|its|they|them|he|she|also|however|but|and|so|then|here|there|as (?:mentioned|noted))\b/i

const words = (s: string) => s.split(/\s+/).filter(Boolean).length
const clip = (s: string, n = 200) =>
  s.length > n ? `${s.slice(0, n - 3)}...` : s
const firstSentence = (s: string) => clip(s.split(/(?<=[.!?])\s+/)[0] ?? s)

type Block = { tag: string; text: string; words: number; heading: string }

/** Content blocks in document order, with the nearest preceding heading. */
function blocks(p: ParsedPage) {
  const scope = p.main ?? p.document.body
  const out: Block[] = []
  let heading = ''
  let afterH1 = -1
  const nodes = Array.from(
    (scope ?? p.document).querySelectorAll(
      'h1,h2,h3,h4,h5,h6,p,li,dd,blockquote,td',
    ),
  ).slice(0, 3000)
  for (const el of nodes) {
    const tag = el.tagName.toLowerCase()
    const t = text(el.textContent, 5000)
    if (/^h[1-6]$/.test(tag)) {
      if (tag === 'h1' && afterH1 < 0) afterH1 = out.length
      heading = t
      out.push({ tag, text: t, words: words(t), heading: '' })
      continue
    }
    // Skip list items that only wrap a paragraph we also visit.
    if (
      ['li', 'td', 'dd', 'blockquote'].includes(tag) &&
      el.querySelector('p,li,blockquote')
    )
      continue
    if (t) out.push({ tag, text: t, words: words(t), heading })
  }
  return { list: out, afterH1 }
}

export function scoreCitationReadiness(
  raw: ParsedPage | ReturnType<typeof editorialPage>,
) {
  const p = 'scope' in raw ? raw : editorialPage(raw)
  const { list, afterH1 } = blocks(p)
  const prose = list.filter((b) => b.tag === 'p')
  const host = hostOf(p.url)
  const checks: ReadinessCheck[] = []
  const check = (name: string, pass: boolean, evidence: string) =>
    checks.push({
      check: name,
      weight: READINESS_WEIGHTS[name] ?? 0,
      pass,
      evidence: clip(evidence),
      fix: FIX[name] ?? '',
    })

  // 1. Direct answer within the first 80 words after the H1.
  const start = afterH1 >= 0 ? afterH1 + 1 : 0
  let seen = 0
  let answer: Block | undefined
  for (const b of afterH1 < 0 ? [] : list.slice(start)) {
    if (/^h[1-6]$/.test(b.tag)) break
    if (b.tag === 'p' && b.words >= 8) {
      answer = b
      break
    }
    seen += b.words
    if (seen >= 80) break
  }
  const answerOk =
    !!answer &&
    seen < 80 &&
    answer.words <= 80 &&
    !firstSentence(answer.text).trim().endsWith('?')
  check(
    'answer-first',
    answerOk,
    answer
      ? `${answer.words} words, starting ${seen} words after the H1: "${firstSentence(answer.text)}"`
      : afterH1 < 0
        ? 'No H1 found.'
        : 'No paragraph of 8+ words within the first 80 words after the H1.',
  )

  // 2. Question-shaped H2/H3s.
  const subs = p.headings.filter((h) => h.level === 2 || h.level === 3)
  const questions = subs.filter((h) => QUESTION.test(h.text))
  check(
    'question-headings',
    questions.length >= 2 ||
      (questions.length >= 1 && questions.length * 3 >= subs.length),
    questions.length
      ? `${questions.length} of ${subs.length} H2/H3 are questions, e.g. "${questions[0]?.text}"`
      : `0 of ${subs.length} H2/H3 are questions.`,
  )

  // 3. Named sources or outbound citations.
  const outbound = [
    ...new Set(
      p.links
        .filter(
          (l) =>
            (!p.main || p.main.contains(l.element)) && hostOf(l.url) !== host,
        )
        .map((l) => hostOf(l.url)),
    ),
  ].sort()
  const phrase = prose.find((b) => SOURCE_PHRASE.test(b.text))
  check(
    'named-sources',
    outbound.length > 0 || !!phrase,
    outbound.length
      ? `Links to ${outbound.length} other sites: ${outbound.slice(0, 5).join(', ')}`
      : phrase
        ? `"${firstSentence(phrase.text)}"`
        : 'No outbound links or named sources in the main content.',
  )

  // 4. Specific numbers and dates.
  const numeric = list.filter((b) => b.tag !== 'h1' && NUMBER.test(b.text))
  check(
    'specific-numbers',
    numeric.length >= 3,
    numeric.length
      ? `${numeric.length} blocks contain numbers or dates, e.g. "${firstSentence(numeric[0]?.text ?? '')}"`
      : 'No numbers, quantities or dates found in the content.',
  )

  // 5. Short self-contained paragraphs.
  const short = prose.filter((b) => b.words <= 80).length
  const longest = prose.reduce((m, b) => Math.max(m, b.words), 0)
  check(
    'short-paragraphs',
    prose.length >= 3 && short / prose.length >= 0.8,
    `${short} of ${prose.length} paragraphs are 80 words or fewer; longest is ${longest} words.`,
  )

  // 6. Lists or tables.
  const scope = p.main ?? p.document.body
  const lists = Array.from(scope?.querySelectorAll('ul,ol') ?? []).filter(
    (l) => l.querySelectorAll('li').length >= 2,
  ).length
  const tables = scope?.querySelectorAll('table').length ?? 0
  check(
    'lists-or-tables',
    lists + tables > 0,
    `${lists} lists with 2+ items, ${tables} tables.`,
  )

  // 7. Definition sentence.
  const def = prose
    .slice(0, 12)
    .flatMap((b) => b.text.split(/(?<=[.!?])\s+/))
    .find(defines)
  check(
    'definition',
    !!def,
    def
      ? `"${clip(def)}"`
      : 'No "X is ..." definition sentence in the first 12 paragraphs.',
  )

  // 8-9. Visible author and date.
  const byline = visibleAuthor(p)
  const bodyText = text(scope?.textContent, 400_000)
  const byPhrase = prose
    .map(
      (b) =>
        /^(?:[Bb]y|[Ww]ritten by|[Aa]uthor:|[Rr]eviewed by)\s+(\p{Lu}[\p{L}'’-]+(?:\s\p{Lu}[\p{L}'’-]+){0,3})/u.exec(
          b.text,
        )?.[1],
    )
    .find(Boolean)
  const author = byline || byPhrase || ''
  check(
    'visible-author',
    !!author,
    author
      ? `Byline: ${author}`
      : authorOf(p)
        ? `Author only in markup (${authorOf(p)}), not shown on the page.`
        : 'No author shown.',
  )
  const shownDate = VISIBLE_DATE.exec(bodyText)?.[0] || ''
  const markup = datesOf(p)
  check(
    'visible-date',
    !!shownDate,
    shownDate
      ? `Shown date: ${shownDate}`
      : markup.published || markup.modified
        ? `Date only in markup (${markup.modified || markup.published}).`
        : 'No date shown.',
  )

  const score = checks.reduce((s, c) => s + (c.pass ? c.weight : 0), 0)
  const fixes = checks
    .filter((c) => !c.pass)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3)
    .map((c) => ({ check: c.check, points: c.weight, fix: c.fix }))
  return { score, checks, fixes, passages: quotablePassages(list, outbound) }
}

/**
 * Rank paragraphs and list items by how well they stand alone as a quoted
 * answer: length in the 25-80 word range, specific numbers, a definition, an
 * answer directly under a question heading, a named source, and no opening
 * reference to earlier text.
 */
export function quotablePassages(list: Block[], outbound: string[] = []) {
  const scored: {
    text: string
    words: number
    heading: string
    score: number
    why: string[]
  }[] = []
  let prevHeading = ''
  let firstUnderHeading = false
  for (const b of list) {
    if (/^h[1-6]$/.test(b.tag)) {
      prevHeading = b.text
      firstUnderHeading = true
      continue
    }
    const underQuestion = firstUnderHeading && QUESTION.test(prevHeading)
    firstUnderHeading = false
    if (!['p', 'li', 'dd', 'blockquote'].includes(b.tag) || b.words < 15)
      continue
    const why: string[] = []
    let score = 0
    if (b.words >= 25 && b.words <= 80) {
      score += 2
      why.push(`${b.words} words, quotable length`)
    } else if (b.words <= 80) {
      score += 1
      why.push(`${b.words} words, short`)
    } else {
      score -= 1
      why.push(`${b.words} words, too long to quote whole`)
    }
    if (NUMBER.test(b.text)) {
      score += 2
      why.push('contains a specific number or date')
    }
    if (defines(b.text)) {
      score += 2
      why.push('defines a term')
    }
    if (underQuestion) {
      score += 2
      why.push('follows a question heading')
    }
    if (
      SOURCE_PHRASE.test(b.text) ||
      outbound.some((d) => b.text.includes(d))
    ) {
      score += 1
      why.push('names a source')
    }
    if (DANGLING.test(b.text)) {
      score -= 2
      why.push('opens by referring to earlier text')
    } else {
      score += 1
      why.push('stands alone')
    }
    scored.push({
      text: clip(b.text, 500),
      words: b.words,
      heading: b.heading,
      score,
      why,
    })
  }
  return scored
    .map((s, i) => ({ ...s, i }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, 5)
    .map(({ i: _i, ...s }) => s)
}
