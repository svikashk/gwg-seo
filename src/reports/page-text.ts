import { inspectHtml } from '../html.js'
import { type Finding, GwgError, report } from '../model.js'
import { fetchHtmlPage } from './page-meta.js'
import { finding } from './search-lib.js'
import { type RunContext, round } from './shared.js'

const STOP = new Set(
  `a about above after again against all am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers herself him himself his how i if in into is it its itself just let me more most my myself no nor not now of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours yourself yourselves also via per may might must shall it's don't can't won't isn't aren't you're we're they're i'm`.split(
    ' ',
  ),
)
const IRREGULAR =
  'arisen|awoken|been|beaten|become|begun|bent|bet|bid|bitten|blown|broken|brought|built|burnt|bought|caught|chosen|come|cost|cut|dealt|done|drawn|driven|eaten|fallen|fed|felt|fought|found|forbidden|forgotten|forgiven|frozen|given|gone|grown|held|hidden|hit|hung|heard|hurt|kept|known|laid|led|left|lent|let|lost|made|meant|met|paid|put|quit|read|ridden|rung|risen|run|said|seen|sought|sold|sent|set|shaken|shown|shut|sung|sunk|sat|slept|spoken|spent|spun|spread|stolen|stuck|struck|sworn|swept|taken|taught|torn|told|thought|thrown|understood|woken|worn|won|withdrawn|written'
/** be-verb, optional -ly adverb, then a past participle (-ed or common irregular). */
const PASSIVE = new RegExp(
  `\\b(am|is|are|was|were|be|been|being)\\s+(?:[a-z]+ly\\s+)?([a-z]+ed|${IRREGULAR})\\b`,
  'gi',
)
const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu

/**
 * Heuristic English syllable count: vowel groups (a, e, i, o, u, y), minus a
 * silent final "e", "es" or "ed" (but not "-le", "-ted", "-ded"), minimum 1.
 * Typically within one syllable of a dictionary count.
 */
export function syllables(word: string): number {
  let w = word.toLowerCase().replace(/[^a-z]/g, '')
  if (!w) return 0
  if (w.length <= 3) return 1
  w = w.replace(/(?:[^laeiouy]es|[^tdaeiouy]ed|[^laeiouy]e)$/, (m) =>
    m.slice(0, 1),
  )
  w = w.replace(/^y/, '')
  return Math.max(1, (w.match(/[aeiouy]+/g) ?? []).length)
}

const tokens = (s: string) =>
  (s.match(WORD) ?? []).map((t) => t.toLowerCase().replace(/’/g, "'"))

/** Split text into sentences at ., ! or ? followed by whitespace or the end. */
export function sentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])["')\]]*\s+(?=["'([]?[\p{Lu}\p{N}])/u)
    .map((s) => s.trim())
    .filter((s) => tokens(s).length > 0)
}

/**
 * Pure readability and term analysis of plain text. Flesch reading ease =
 * 206.835 - 1.015 x (words / sentences) - 84.6 x (syllables / words).
 * Flesch-Kincaid grade = 0.39 x (words / sentences) + 11.8 x
 * (syllables / words) - 15.59. Syllables use the heuristic in syllables().
 * Density = occurrences x words in the term / total words x 100.
 */
export function analyzeText(text: string, keyword?: string) {
  const list = sentences(text)
  const perSentence = list.map(tokens)
  const words = perSentence.flat()
  const wordCount = words.length
  const sentenceCount = Math.max(list.length, wordCount ? 1 : 0)
  const syl = words.reduce((s, w) => s + syllables(w), 0)
  const wps = sentenceCount ? wordCount / sentenceCount : 0
  const spw = wordCount ? syl / wordCount : 0
  const ngram = (n: number) => {
    const counts = new Map<string, number>()
    for (const sent of perSentence)
      for (let i = 0; i + n <= sent.length; i++) {
        const g = sent.slice(i, i + n)
        const first = g[0] as string
        const last = g[n - 1] as string
        if (STOP.has(first) || STOP.has(last)) continue
        if (g.some((t) => /^\d+$/.test(t) || t.length < 2)) continue
        const key = g.join(' ')
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    return [...counts]
      .filter(([, c]) => c >= 2)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 15)
      .map(([term, count]) => ({
        term,
        count,
        densityPct: round(((count * n) / wordCount) * 100, 2),
      }))
  }
  const passive = Array.from(text.matchAll(PASSIVE), (m) => m[0])
  let kw = null
  if (keyword?.trim() && tokens(keyword).length) {
    const k = tokens(keyword)
    let exact = 0
    for (const sentence of perSentence)
      for (let i = 0; i + k.length <= sentence.length; i++)
        if (k.every((t, j) => sentence[i + j] === t)) {
          exact++
          i += k.length - 1
        }
    const set = new Set(k)
    const perToken = Object.fromEntries(
      [...set].map((t) => [t, words.filter((w) => w === t).length]),
    )
    const tokenHits = words.filter((w) => set.has(w)).length
    kw = {
      keyword: k.join(' '),
      exactCount: exact,
      exactDensityPct: wordCount
        ? round(((exact * k.length) / wordCount) * 100, 2)
        : 0,
      tokenCount: tokenHits,
      tokenDensityPct: wordCount ? round((tokenHits / wordCount) * 100, 2) : 0,
      perToken,
    }
  }
  return {
    words: wordCount,
    sentences: sentenceCount,
    syllables: syl,
    characters: text.replace(/\s+/g, ' ').trim().length,
    averageWordsPerSentence: round(wps, 1),
    averageSyllablesPerWord: round(spw, 2),
    fleschReadingEase: wordCount
      ? round(206.835 - 1.015 * wps - 84.6 * spw, 1)
      : null,
    fleschKincaidGrade: wordCount
      ? round(0.39 * wps + 11.8 * spw - 15.59, 1)
      : null,
    readingTimeMinutes: round(wordCount / 238, 1),
    longestSentences: list
      .map((s, i) => ({
        words: perSentence[i]?.length ?? 0,
        text: s.slice(0, 300),
      }))
      .sort((a, b) => b.words - a.words)
      .slice(0, 5),
    passiveVoice: {
      heuristic: true,
      count: passive.length,
      examples: passive.slice(0, 10),
    },
    topTerms: { one: ngram(1), two: ngram(2), three: ngram(3) },
    keyword: kw,
  }
}

/** Where a keyword appears in page structure (whole-token phrase match). Pure. */
export function keywordPlacement(
  keyword: string,
  page: { title: string; h1: string[]; text: string; subheadings: string[] },
) {
  const k = tokens(keyword).join(' ')
  const has = (s: string) =>
    !!k && ` ${tokens(s).join(' ')} `.includes(` ${k} `)
  return {
    title: has(page.title),
    h1: page.h1.some(has),
    first100Words: has(tokens(page.text).slice(0, 100).join(' ')),
    subheadings: page.subheadings.filter(has).length,
  }
}

export async function pageText(
  input: { url?: string; text?: string; keyword?: string },
  ctx: RunContext,
) {
  if (!input.url === !input.text)
    throw new GwgError('INVALID_INPUT', 'Provide exactly one of url or text.')
  const reasons = [
    'Readability formulas were designed for English; scores for other languages are not comparable.',
    'Syllables and passive voice are heuristic counts, not linguistic parsing.',
  ]
  let text = input.text ?? ''
  let placement = null
  let status: number | null = null
  let url = 'text:input'
  if (input.url) {
    const response = await fetchHtmlPage(input.url, ctx)
    status = response.status
    const page = inspectHtml(response, { keepText: true, keepExtras: true })
    url = page.url
    text = status >= 400 ? '' : (page.text ?? '')
    reasons.push(
      'Visible text is all body text in the fetched HTML (navigation and footer included); JavaScript was not executed.',
      ...page.truncated,
    )
    if (input.keyword && status < 400)
      placement = keywordPlacement(input.keyword, {
        title: page.title,
        h1: page.headings,
        text,
        subheadings: page.extras?.subheadings ?? [],
      })
  }
  const analysis = analyzeText(text, input.keyword)
  const f: Finding[] = []
  if (status !== null && status >= 400) {
    reasons.push(
      `HTTP ${status}. The error document was excluded from copy analysis.`,
    )
    f.push(
      finding(
        'page-http-error',
        url,
        `The page returned HTTP ${status}.`,
        'Check the destination before reviewing the copy.',
        'error',
      ),
    )
  }
  if (analysis.words && analysis.words < 300 && input.url)
    f.push(
      finding(
        'text-short',
        url,
        `${analysis.words} words of visible text.`,
        'Read the page and decide whether it fully answers its query; word count alone is not a quality rule.',
      ),
    )
  if (analysis.fleschReadingEase !== null && analysis.fleschReadingEase < 30)
    f.push(
      finding(
        'text-hard-to-read',
        url,
        `Flesch reading ease ${analysis.fleschReadingEase} (grade ${analysis.fleschKincaidGrade}); average ${analysis.averageWordsPerSentence} words per sentence.`,
        'Read the longest sentences listed in the report aloud and split the ones that lose you.',
      ),
    )
  if (analysis.keyword && analysis.keyword.exactDensityPct > 3)
    f.push(
      finding(
        'keyword-repetition',
        url,
        `"${analysis.keyword.keyword}" appears ${analysis.keyword.exactCount} times (${analysis.keyword.exactDensityPct}% of words).`,
        'Read the passages that repeat it and use natural variations where the repetition reads awkwardly.',
      ),
    )
  if (placement && !placement.title && !placement.h1)
    f.push(
      finding(
        'keyword-not-in-title-h1',
        url,
        `"${input.keyword}" is in neither the title nor the H1.`,
        'Check whether the page is really about this phrase; if so, name it in the title or main heading.',
      ),
    )
  const result = report(
    'page.text',
    {
      source: input.url ? url : 'text',
      ...analysis,
      placement,
      ...(status !== null ? { status } : {}),
    },
    reasons,
    f,
  )
  if (!analysis.words) {
    result.coverage.status = 'unavailable'
    result.coverage.reasons.push('No words found to analyze.')
  }
  return result
}
