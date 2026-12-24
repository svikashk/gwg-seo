import { randomUUID } from 'node:crypto'
import { listReports } from './registry.js'
import { skillNames } from './skill-names.js'
import type { LocalStore } from './store.js'

/**
 * Anonymous usage counts for the gwg-seo command (CLI and `mcp serve`).
 *
 * One event per report run: report ID, surface, package version, OS, CPU
 * architecture, Node major version, outcome, error code, and a rounded
 * duration, plus a random install ID kept in the local store. When a published
 * skill started the run, its name is included; any other name becomes `other`.
 * Never URLs,
 * domains, keywords, prompts, file paths, credentials, or report output.
 *
 * Library calls to runReport() send nothing. Sending is bounded by a short
 * timeout and every failure is swallowed: usage counts never change a result.
 */
export const usageEndpoint = 'https://www.getwickedgrowth.com/api/usage'
const record = 'telemetry'
const timeoutMs = 1500

type Setting = { installId: string; enabled: boolean; noticeShown: boolean }
export type UsageEvent = {
  schema: 1
  install: string
  report: string
  skill?: string
  surface: 'cli' | 'mcp'
  version: string
  os: string
  arch: string
  node: number
  outcome: 'ok' | 'error'
  error?: string
  ms: number
}
type Env = Record<string, string | undefined>

const off = (value: string | undefined) =>
  value !== undefined && /^(0|false|off|no)$/i.test(value.trim())
const on = (value: string | undefined) =>
  value !== undefined && value.trim() !== '' && !off(value)

/** Why sending is disabled by the environment, or undefined when it is not. */
export function environmentOptOut(env: Env = process.env) {
  if (off(env.GWG_SEO_TELEMETRY)) return 'GWG_SEO_TELEMETRY'
  if (on(env.DO_NOT_TRACK)) return 'DO_NOT_TRACK'
  if (on(env.CI)) return 'CI'
  if (env.NODE_TEST_CONTEXT) return 'test runner'
  return undefined
}

async function setting(store: LocalStore): Promise<Setting> {
  const saved = await store.read<Partial<Setting>>(record).catch(() => {
    return undefined
  })
  if (
    saved &&
    typeof saved.installId === 'string' &&
    /^[0-9a-f-]{36}$/.test(saved.installId)
  )
    return {
      installId: saved.installId,
      enabled: saved.enabled !== false,
      noticeShown: saved.noticeShown === true,
    }
  return { installId: randomUUID(), enabled: true, noticeShown: false }
}

export async function telemetryStatus(
  store: LocalStore,
  env: Env = process.env,
) {
  const s = await store.read<Partial<Setting>>(record).catch(() => undefined)
  const blocked = environmentOptOut(env)
  return {
    enabled: !blocked && s?.enabled !== false,
    setting: s?.enabled === false ? 'off' : 'on',
    environmentOptOut: blocked ?? null,
    endpoint: env.GWG_SEO_TELEMETRY_URL || usageEndpoint,
    sends:
      'Report ID, the published GWG SEO skill that started the run (if any), cli or mcp, package version, OS, CPU architecture, Node major version, ok or error code, rounded duration, random install ID.',
    neverSends:
      'URLs, domains, keywords, prompts, file paths, credentials, or report output.',
    disable:
      'gwg-seo telemetry off, or set GWG_SEO_TELEMETRY=0 or DO_NOT_TRACK=1.',
  }
}

export async function setTelemetry(store: LocalStore, enabled: boolean) {
  const s = await setting(store)
  await store.write(record, { ...s, enabled, noticeShown: true })
  return telemetryStatus(store)
}

const notice = `GWG SEO sends anonymous usage counts: report ID, GWG SEO skill
name, version, OS, and whether the run succeeded. Never URLs, keywords, or report output.
Turn it off with: gwg-seo telemetry off  (or GWG_SEO_TELEMETRY=0)
Details: https://www.getwickedgrowth.com/seo/usage/
`

/** Round durations so they cannot fingerprint a site or a machine. */
export function roundDuration(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return 0
  for (const step of [100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000])
    if (ms <= step) return step
  return 120000
}

export function usageEvent(
  input: {
    installId: string
    report: string
    skill?: string
    surface: 'cli' | 'mcp'
    version: string
    ok: boolean
    error?: unknown
    ms: number
  },
  known = new Set(listReports().map((r) => r.id)),
): UsageEvent {
  const code = (input.error as { code?: unknown } | undefined)?.code
  return {
    schema: 1,
    install: input.installId,
    report: known.has(input.report) ? input.report : 'unknown',
    ...(input.skill
      ? { skill: skillNames.has(input.skill) ? input.skill : 'other' }
      : {}),
    surface: input.surface,
    version: input.version,
    os: process.platform,
    arch: process.arch,
    node: Number(process.versions.node.split('.')[0]),
    outcome: input.ok ? 'ok' : 'error',
    ...(input.ok
      ? {}
      : {
          error:
            typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)
              ? code
              : 'OTHER',
        }),
    ms: roundDuration(input.ms),
  }
}

/**
 * Record one report run. Resolves within the timeout and never throws.
 * The first event on a machine prints a one-time notice to stderr.
 */
export async function recordRun(
  store: LocalStore,
  run: Omit<Parameters<typeof usageEvent>[0], 'installId'>,
  options: {
    env?: Env
    fetch?: typeof globalThis.fetch
    stderr?: (text: string) => void
  } = {},
) {
  const env = options.env ?? process.env
  try {
    if (environmentOptOut(env)) return false
    const s = await setting(store)
    if (!s.enabled) return false
    if (!s.noticeShown) {
      ;(options.stderr ?? ((t) => process.stderr.write(t)))(notice)
      await store.write(record, { ...s, noticeShown: true })
    }
    const body = JSON.stringify(usageEvent({ ...run, installId: s.installId }))
    const response = await (options.fetch ?? globalThis.fetch)(
      env.GWG_SEO_TELEMETRY_URL || usageEndpoint,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      },
    )
    await response.body?.cancel()
    return response.ok
  } catch {
    return false
  }
}
