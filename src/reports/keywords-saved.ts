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
export async function readList(store: LocalStore, name: string) {
  const value = await store.read<KeywordList>(`keywords-${name}`)
  if (!value || !Array.isArray(value.keywords))
    throw new GwgError('LIST_MISSING', `Keyword list ${name} was not found.`)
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
  id: 'keywords.saved',
  category: 'keywords',
  requires: ['snapshots'],
  description:
    'Manage locally saved keyword lists (list, show, add, remove, delete). Lists feed keywords.rank-check and other keyword reports. No network calls.',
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
      for (const id of ids) {
        const value = await store.read<KeywordList>(id)
        if (value && Array.isArray(value.keywords))
          lists.push({
            name: value.name,
            keywords: value.keywords.length,
            updatedAt: value.updatedAt,
          })
      }
      return report('keywords.saved', { action, lists })
    }
    if (!list)
      throw new GwgError('INVALID_INPUT', `Provide list for action ${action}.`)
    const id = `keywords-${list}`
    if (action === 'show')
      return report('keywords.saved', {
        action,
        list: await readList(store, list),
      })
    if (action === 'delete') {
      await readList(store, list)
      await store.remove(id)
      return report('keywords.saved', { action, deleted: list })
    }
    if (!keywords?.length)
      throw new GwgError(
        'INVALID_INPUT',
        `Provide keywords for action ${action}.`,
      )
    const existing =
      (await store.read<KeywordList>(id))?.keywords ??
      (action === 'remove' ? await readList(store, list) : undefined)
        ?.keywords ??
      []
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
      const drop = new Set(keywords.map((k) => k.toLowerCase().trim()))
      next = existing.filter((k) => !drop.has(k.toLowerCase()))
    }
    const value: KeywordList = {
      name: list,
      keywords: next,
      updatedAt: new Date().toISOString(),
    }
    await store.write(id, value)
    return report(
      'keywords.saved',
      { action, list: value, changed: Math.abs(next.length - existing.length) },
      reasons,
    )
  },
})
