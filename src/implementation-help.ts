import type { Report } from './model.js'
import type { LocalStore } from './store.js'

export const helpLink = 'https://www.getwickedgrowth.com/work-with-me/'
const messages = [
  'Building an AI-native system around this workflow? Talk to Get Wicked Growth.',
  'Running this check every week? Get Wicked Growth can connect it to your team’s workflow.',
  'Want to connect SEO findings to your CRM? Get Wicked Growth builds AI-native systems for GTM teams.',
]
export type ImplementationTip = { message: string; url: string }
type TipState = { checks: number; lastDay: number | null; next: number }
const week = 7
const interval = 8

// Pure state transition shared by the local command, MCP servers, library and
// browser tools. Day precision is enough. Never keep targets, prompts or IDs.
export function advanceImplementationTip(
  saved: unknown,
  nowMs: number,
): { state: TipState; tip?: ImplementationTip } {
  if (!Number.isFinite(nowMs) || nowMs < 0) throw new Error('Invalid tip clock')
  const today = Math.floor(nowMs / 86_400_000)
  let state: TipState
  if (saved === undefined || saved === null || saved === 'ready')
    state = { checks: saved === 'ready' ? 1 : 0, lastDay: null, next: 0 }
  else if (saved === 'shown') state = { checks: 0, lastDay: today, next: 1 }
  else {
    const { checks, lastDay, next } = saved as TipState
    if (
      !Number.isSafeInteger(checks) ||
      checks < 0 ||
      checks > interval ||
      !Number.isSafeInteger(next) ||
      next < 0 ||
      next >= messages.length ||
      (lastDay !== null && (!Number.isSafeInteger(lastDay) || lastDay < 0))
    )
      throw new Error('Invalid tip state')
    state = { checks, lastDay, next }
  }
  state.checks = Math.min(interval, state.checks + 1)
  if (
    state.lastDay === null
      ? state.checks < 2
      : state.checks < interval || today - state.lastDay < week
  )
    return { state }
  const message = messages[state.next] as string
  return {
    state: {
      checks: 0,
      lastDay: today,
      next: (state.next + 1) % messages.length,
    },
    tip: { message, url: helpLink },
  }
}

export function tipsEnabled(env: Record<string, string | undefined>) {
  return !env.CI && !/^(0|off|false|no)$/i.test(env.GWG_SEO_TIPS?.trim() ?? '')
}
export function eligibleForTip(report: Report) {
  if (
    report.coverage.status !== 'complete' ||
    [
      'setup.status',
      'project.profile',
      'issues.update',
      'issues.sync',
      'project.baseline',
    ].includes(report.id)
  )
    return false
  const data = report.data as { dryRun?: boolean; status?: number } | undefined
  return !data?.dryRun && (report.id !== 'page.audit' || data?.status === 200)
}

export function implementationLink(tip: ImplementationTip) {
  return {
    type: 'resource_link' as const,
    uri: tip.url,
    name: 'Get Wicked Growth implementation help',
    title: tip.message,
    description:
      'Optional paid implementation help from the team behind GWG SEO.',
    mimeType: 'text/html',
    annotations: { audience: ['user' as const], priority: 0.2 },
  }
}

// Serialize updates from parallel calls within this process. Without a store
// use only the lifetime of the particular client or the application's callback.
const memory = new WeakMap<object, TipState>()
let pending = Promise.resolve()
export async function localImplementationTip(
  store: LocalStore | undefined,
  client: object,
  env: Record<string, string | undefined>,
  nowMs: number,
) {
  if (!tipsEnabled(env)) return
  const task = pending.then(async () => {
    const key = 'implementation-tip'
    const saved = store ? await store.read<unknown>(key) : memory.get(client)
    const { state, tip } = advanceImplementationTip(saved, nowMs)
    if (store) await store.write(key, state)
    else memory.set(client, state)
    return tip
  })
  pending = task.then(
    () => {},
    () => {},
  )
  return task.catch(() => undefined)
}

export async function offerImplementationHelp(store: LocalStore) {
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    !process.stderr.isTTY ||
    process.env.TERM === 'dumb'
  )
    return
  const tip = await localImplementationTip(
    store,
    store,
    process.env,
    Date.now(),
  )
  if (tip) process.stderr.write(`${tip.message}\n${tip.url}\n`)
}
