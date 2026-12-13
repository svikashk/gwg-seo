/** Use the same vocabulary for a configured industry and a CRM observation.
 * An unreadable code cannot prove a contact is outside the target group. */
export function fitIndustry(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > 100 ||
    /[\p{Cc}\p{Cf}]/u.test(value)
  )
    return
  const name = value.trim().normalize('NFC').toLowerCase()
  if (
    !name ||
    name.length > 100 ||
    /^(?:\(not set\)|unknown|n\/a|null|\[redacted\]|\(other\))$/.test(name) ||
    /@|:\/\/|^(?:bearer\s|pat-|sk-)|\d{9}|[a-f\d]{32}|^[-+=]/iu.test(name)
  )
    return
  return name
}

/** Compare exact CRM industry codes only. Never infer a code from buyer prose. */
export function normalizeFitIndustries(values: string[]) {
  if (!Array.isArray(values) || !values.length || values.length > 50)
    throw new Error('Use 1 to 50 industry values.')
  const names = new Set<string>()
  for (const value of values) {
    const name = fitIndustry(value)
    if (!name)
      throw new Error(
        'Use exact non-personal industry values up to 100 characters. Omit missing values, placeholders and private identifiers.',
      )
    names.add(name)
  }
  return [...names].sort()
}
