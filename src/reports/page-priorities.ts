// The caller supplies one metric and one window, with paths already scoped to
// the same origin. Keep this calculation independent of profile and network I/O.
export type PagePriorityInput = {
  id: string
  score: number
  landingPath: string | null
  observed: number | null
}

export type PriorityDecision = {
  baseId: string | null
  halfId: string | null
  selectedId: string | null
  moved: number
  status: 'no-comparison' | 'first-unmatched' | 'same-first' | 'changed-first'
  sensitive: boolean | null
}

export function unweightedDecision(first?: string): PriorityDecision {
  return {
    baseId: first ?? null,
    halfId: null,
    selectedId: first ?? null,
    moved: 0,
    status: 'no-comparison',
    sensitive: null,
  }
}

// Shared by the report CSV and the generic report renderer.
export function decisionColumns(
  decision?: Record<string, unknown>,
  row?: Record<string, unknown>,
) {
  return {
    halfRank: row?.halfRank,
    halfScore: row?.halfScore,
    decisionStatus: decision?.status,
    moved: decision?.moved,
    sensitive: decision?.sensitive,
    baseId: decision?.baseId,
    halfId: decision?.halfId,
    selectedId: decision?.selectedId,
  }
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
      halfScore: applied
        ? round(
            score * (observed === null ? 1 : 1 + 0.5 * (observed / maximum)),
          )
        : null,
      issuesOnPage:
        landingPath === null ? 0 : (paths.get(landingPath)?.issues ?? 0),
    }
  })
  // Replay exactly the same eligible positions, including those beyond
  // the display limit. Only the size of the commercial bonus changes.
  const order = (key: 'weightedScore' | 'halfScore') => {
    if (!applied) return base
    const sorted = base
      .filter((r) => r.observed !== null)
      .sort((a, b) => (b[key] ?? 0) - (a[key] ?? 0) || a.baseRank - b.baseRank)
    let cursor = 0
    return base.map((r) => (r.observed === null ? r : (sorted[cursor++] ?? r)))
  }
  const full = order('weightedScore')
  const half = order('halfScore')
  const halfRanks = new Map(half.map((row, index) => [row.id, index + 1]))
  const decision = unweightedDecision(base[0]?.id)
  if (applied) {
    decision.halfId = half[0]?.id ?? null
    decision.selectedId = full[0]?.id ?? null
    decision.moved = full.filter(
      (row, index) => row.baseRank !== index + 1,
    ).length
    if (base[0]?.observed === null) decision.status = 'first-unmatched'
    else {
      decision.status =
        decision.baseId === decision.selectedId ? 'same-first' : 'changed-first'
      decision.sensitive = decision.halfId !== decision.selectedId
    }
  }
  const counted = new Set<string>()
  const ranked = full.map((row, index) => {
    const halfRank = applied ? (halfRanks.get(row.id) ?? null) : null
    const path = row.landingPath
    const countOnce = path !== null && !counted.has(path) ? row.observed : null
    if (path !== null) counted.add(path)
    return { ...row, rank: index + 1, halfRank, countOnce }
  })
  return {
    ranked,
    decision,
    applied,
    pages,
    sharedPages,
    matched,
    maximum: pages ? maximum : null,
    uniqueObserved: pages ? total / scale : null,
  }
}
