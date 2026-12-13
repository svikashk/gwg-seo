import { z } from 'zod'
import { GwgError, report } from '../model.js'
import type { LocalStore } from '../store.js'
import { define, type RunContext } from './shared.js'

/**
 * Saved keyword lists. Storage contract shared with other reports: store id
 * `keywords-<list>` holding {name, keywords, updatedAt}.
 */
export type KeywordList = {
  name: string
  keywords: string[]
  updatedAt: string
}

export const listName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,59}$/)
  .describe('List name: 1-60 lowercase letters, digits, or hyphens')
export const keyword = z.string().trim().min(1).max(200)
export const MAX_SAVED = 1000

export function requireStore(context: RunContext): LocalStore {
  if (!context.store)
    throw new GwgError(
      'STORE_REQUIRED',
      'Saved keyword lists need local storage. Run through the gwg-seo CLI or MCP server.',
    )
  return context.store
}
// Legacy lists may have no timestamp or store a calendar date. Do not
// invent a save time, expose unknown fields or silently drop damaged terms.
const record = z.strictObject({
  name: z.string().optional(),
  keywords: z.array(keyword).max(MAX_SAVED),
  updatedAt: z
    .union([z.iso.date(), z.iso.datetime({ offset: true })])
    .optional(),
})
const recovery =
  'Back up the local record and restore a verified copy before retrying. Do not share the file.'
async function loadList(store: LocalStore, name: string, missingCode: string) {
  let value: unknown
  try {
    value = await store.read<unknown>(`keywords-${name}`)
  } catch (error) {
    const code =
      error instanceof GwgError &&
      ['STORE_READ', 'STORE_FORMAT', 'STORE_LIMIT', 'UNSAFE_STORE'].includes(
        error.code,
      )
        ? error.code
        : 'STORE_READ'
    throw new GwgError(
      code,
      `Cannot read the saved keyword list safely. ${recovery}`,
    )
  }
  if (value === undefined) return
  // Avoid validating unbounded arrays from manually edited files.
  const terms =
    value && typeof value === 'object' && 'keywords' in value
      ? value.keywords
      : undefined
  if (Array.isArray(terms) && terms.length <= MAX_SAVED) {
    const parsed = record.safeParse(value)
    if (
      parsed.success &&
      (parsed.data.name === undefined || parsed.data.name === name)
    ) {
      const keywords = dedupe(parsed.data.keywords)
      if (keywords.length === terms.length)
        return { ...parsed.data, name, keywords }
    }
    // Older rank tracking clients expect KEYWORDS_MISSING for blank lists.
    if (
      missingCode === 'KEYWORDS_MISSING' &&
      terms.length &&
      terms.every((k) => typeof k === 'string' && !k.trim())
    )
      throw new GwgError(
        missingCode,
        'The saved keyword list contains no usable terms. Save at least one keyword first.',
      )
  }
  throw new GwgError(
    'LIST_INVALID',
    `Check the list name, unique terms, date and saved fields. ${recovery}`,
  )
}
export async function readList(
  store: LocalStore,
  name: string,
  missingCode = 'LIST_MISSING',
) {
  const value = await loadList(store, name, missingCode)
  if (!value)
    throw new GwgError(
      missingCode,
      missingCode === 'KEYWORDS_MISSING'
        ? 'No saved keyword list was found. Use keywords.lists with action list to check the saved names.'
        : 'Keyword list was not found. Use keywords.lists with action list to check the saved names.',
    )
  return value
}
/** Case-insensitive dedupe that keeps the first spelling. */
export function dedupe(values: string[]) {
  const seen = new Set<string>(),
    out: string[] = []
  for (const raw of values) {
    const v = raw.replace(/\s+/g, ' ').trim()
    const k = v.toLowerCase()
    if (v && !seen.has(k)) {
      seen.add(k)
      out.push(v)
    }
  }
  return out
}

export const savedReport = define({
  id: 'keywords.lists',
  category: 'keywords',
  requires: ['snapshots'],
  description:
    'Manage locally saved keyword lists (list, show, add, remove, delete). Lists feed keywords.live-rank and other keyword reports. No network calls.',
  schema: z.strictObject({
    action: z.enum(['list', 'show', 'add', 'remove', 'delete']),
    list: listName.optional(),
    keywords: z.array(keyword).max(MAX_SAVED).optional(),
  }),
  run: async ({ action, list, keywords }, context) => {
    const store = requireStore(context)
    if (action === 'list') {
      const ids = await store.ids('keywords-')
      const lists = []
      let unreadable = 0
      for (const id of ids) {
        const name = id.slice('keywords-'.length)
        if (!listName.safeParse(name).success) {
          unreadable++
          continue
        }
        try {
          const value = await readList(store, name)
          lists.push({
            name: value.name,
            keywords: value.keywords.length,
            updatedAt: value.updatedAt,
          })
        } catch (error) {
          if (!(error instanceof GwgError)) throw error
          unreadable++
        }
      }
      const result = report(
        'keywords.lists',
        { action, lists, unreadable },
        unreadable
          ? [
              `${unreadable} saved keyword list records could not be read or validated. The inventory is incomplete. ${recovery}`,
            ]
          : [],
      )
      if (unreadable && !lists.length) result.coverage.status = 'unavailable'
      return result
    }
    if (!list)
      throw new GwgError('INVALID_INPUT', `Provide list for action ${action}.`)
    const id = `keywords-${list}`
    if (action === 'show')
      return report('keywords.lists', {
        action,
        list: await readList(store, list),
      })
    if (action === 'delete') {
      await readList(store, list)
      await store.remove(id)
      return report('keywords.lists', { action, deleted: list })
    }
    if (!keywords?.length)
      throw new GwgError(
        'INVALID_INPUT',
        `Provide keywords for action ${action}.`,
      )
    const existing =
      action === 'add'
        ? ((await loadList(store, list, 'LIST_MISSING'))?.keywords ?? [])
        : (await readList(store, list)).keywords
    let next: string[]
    const reasons: string[] = []
    if (action === 'add') {
      const merged = dedupe([...existing, ...keywords])
      if (merged.length > MAX_SAVED)
        reasons.push(
          `List capped at ${MAX_SAVED} keywords; ${merged.length - MAX_SAVED} were not saved.`,
        )
      next = merged.slice(0, MAX_SAVED)
    } else {
      const drop = new Set(dedupe(keywords).map((k) => k.toLowerCase()))
      next = existing.filter((k) => !drop.has(k.toLowerCase()))
    }
    const value: KeywordList = {
      name: list,
      keywords: next,
      updatedAt: new Date().toISOString(),
    }
    await store.write(id, value)
    return report(
      'keywords.lists',
      { action, list: value, changed: Math.abs(next.length - existing.length) },
      reasons,
    )
  },
})
