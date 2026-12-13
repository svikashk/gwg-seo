// The caller supplies one metric and one window, with paths already scoped to
// the same origin. Keep this calculation independent of profile and network I/O.
export type PagePriorityInput = {
  id: string
  score: number
  landingPath: string | null
  observed: number | null
}

const round = (n: number) => Number(n.toFixed(4))

// CSV and JSON use the shortest decimal form. It must agree with the
// two-decimal display, including near the safe-integer cents boundary.
const exactMoney = (value: number) =>
  value.toFixed(2).replace(/\.00$|(?<=\.\d)0$/, '') === String(value)

/** The input order is the base ranking. Only matched positions can move.
 * Totals cover the entire input. countOnce also works on any ranked prefix. */
export function comparePagePriorities(
  rows: readonly PagePriorityInput[],
  money = false,
) {
  const paths = new Map<string, { value: number | null; issues: number }>()
  const ids = new Set<string>()
  const scale = money ? 100 : 1
  let total = 0,
    maximum = 0,
    sharedPages = 0,
    pages = 0,
    matched = 0
  for (const { id, score, landingPath, observed } of rows) {
    if (typeof id !== 'string' || !id.trim() || ids.has(id))
      throw new Error('Give every issue a distinct identifier.')
    ids.add(id)
    if (!Number.isFinite(score) || score < 0 || !Number.isFinite(score * 2))
      throw new Error('Use a finite, nonnegative base score for every issue.')
    if (landingPath === null && observed === null) continue
    if (
      typeof landingPath !== 'string' ||
      !/^\/(?!\/)/.test(landingPath) ||
      /[?#\\\s]/.test(landingPath)
    )
      throw new Error(
        'Use one landing path beginning with / without parameters or fragments.',
      )
    const group = paths.get(landingPath)
    if (group && group.value !== observed)
      throw new Error(
        'Use the same observation for every issue on a landing page. Keep missing values separate from zero.',
      )
    if (!group) paths.set(landingPath, { value: observed, issues: 1 })
    else group.issues++
    if (observed === null) continue
    if (
      !Number.isFinite(observed) ||
      observed < 0 ||
      (money && !exactMoney(observed)) ||
      !Number.isSafeInteger(Math.round(observed * scale)) ||
      Math.round(observed * scale) / scale !== observed
    )
      throw new Error(
        money
          ? 'Use nonnegative amounts with at most two decimal places within safe precision.'
          : 'Use nonnegative whole counts within safe precision.',
      )
    matched++
    if (group) {
      if (group.issues === 2) sharedPages++
      continue
    }
    pages++
    total += Math.round(observed * scale)
    if (!Number.isSafeInteger(total))
      throw new Error('The total exceeds safe precision.')
    maximum = Math.max(maximum, observed)
  }
  if (
    Math.round((total / scale) * scale) !== total ||
    (money && !exactMoney(total / scale))
  )
    throw new Error('The total exceeds safe precision.')
  const applied = pages >= 2 && maximum > 0
  const base = rows.map(({ id, score, landingPath, observed }, i) => {
    const weight = applied && observed !== null ? 1 + observed / maximum : 1
    return {
      id,
      score,
      landingPath,
      observed,
      baseRank: i + 1,
      weight: round(weight),
      weightedScore: round(score * weight),
      issuesOnPage:
        landingPath === null ? 0 : (paths.get(landingPath)?.issues ?? 0),
    }
  })
  const sorted = base
    .filter((row) => row.observed !== null)
    .sort(
      (a, b) => b.weightedScore - a.weightedScore || a.baseRank - b.baseRank,
    )
  const counted = new Set<string>()
  let cursor = 0
  const ranked = base.map((original, index) => {
    const row =
      applied && original.observed !== null
        ? (sorted[cursor++] ?? original)
        : original
    const path = row.landingPath
    const countOnce = path !== null && !counted.has(path) ? row.observed : null
    if (path !== null) counted.add(path)
    return { ...row, rank: index + 1, countOnce }
  })
  return {
    ranked,
    applied,
    pages,
    sharedPages,
    matched,
    maximum: pages ? maximum : null,
    uniqueObserved: pages ? total / scale : null,
  }
}
