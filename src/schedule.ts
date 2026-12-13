/**
 * Scheduling helper for the fix-first loop. Prints a launchd plist (macOS) or
 * crontab lines (elsewhere) for two jobs, and runs those jobs:
 * - weekly: issues.sync (alerts), issues.outcomes, reporting.progress
 * - daily: index checks for conversion pages (issues.sync with index.inspect)
 * Nothing is installed unless the operator passes --install.
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { type Approval, measurementGuard } from './conversion-consent.js'
import { coverageGaps, GwgError, type Report } from './model.js'
import type { RunContext } from './reports/shared.js'
import type { LocalStore } from './store.js'

export type ScheduleOptions = {
  project: string
  platform: NodeJS.Platform
  node: string
  cli: string
  home: string
  storeRoot: string
  /** 0 Sunday .. 6 Saturday, default 1 (Monday). */
  weekday?: number
  /** Hour for both jobs, default 8 (weekly) and 7 (daily). */
  hour?: number
}
export type ScheduleJob = {
  job: 'weekly' | 'daily'
  when: string
  command: string[]
  log: string
  file?: { path: string; content: string }
  cronLine?: string
}

const xml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      })[c] ?? c,
  )
const sh = (s: string) =>
  /^[\w./:@=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`

/** Pure: the files or crontab lines for a project's jobs. */
export function scheduleFiles(o: ScheduleOptions) {
  if (!/^[a-z0-9][a-z0-9_-]{0,50}$/i.test(o.project))
    throw new GwgError('INVALID_INPUT', 'Use a saved project name.')
  for (const value of [o.node, o.cli, o.home, o.storeRoot])
    if (!isAbsolute(value) || /[\r\n%]/.test(value))
      throw new GwgError(
        'INVALID_INPUT',
        'Use absolute schedule paths without newlines or percent signs.',
      )
  const weekday = o.weekday ?? 1,
    weeklyHour = o.hour ?? 8,
    dailyHour = o.hour === undefined ? 7 : (o.hour + 23) % 24
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)
    throw new GwgError('INVALID_INPUT', 'weekday must be 0 to 6.')
  if (!Number.isInteger(weeklyHour) || weeklyHour < 0 || weeklyHour > 23)
    throw new GwgError('INVALID_INPUT', 'hour must be 0 to 23.')
  const launchd = o.platform === 'darwin'
  const jobs: ScheduleJob[] = (['weekly', 'daily'] as const).map((job) => {
    const command = [
      o.node,
      o.cli,
      'schedule',
      'run',
      '--project',
      o.project,
      '--job',
      job,
    ]
    const log = join(o.storeRoot, `schedule-${o.project}.log`)
    const hour = job === 'weekly' ? weeklyHour : dailyHour
    const when =
      job === 'weekly'
        ? `every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][weekday]} at ${hour}:00`
        : `every day at ${hour}:00`
    if (launchd) {
      const label = `com.getwickedgrowth.gwg-seo.${o.project}.${job}`
      const interval =
        job === 'weekly'
          ? `<dict><key>Weekday</key><integer>${weekday}</integer><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>0</integer></dict>`
          : `<dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>0</integer></dict>`
      const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>EnvironmentVariables</key>
  <dict><key>GWG_SEO_HOME</key><string>${xml(o.storeRoot)}</string></dict>
  <key>Umask</key><integer>63</integer>
  <key>ProgramArguments</key>
  <array>
${command.map((c) => `    <string>${xml(c)}</string>`).join('\n')}
  </array>
  <key>StartCalendarInterval</key>${interval}
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`
      return {
        job,
        when,
        command,
        log,
        file: {
          path: join(o.home, 'Library', 'LaunchAgents', `${label}.plist`),
          content,
        },
      }
    }
    const cron =
      job === 'weekly' ? `0 ${hour} * * ${weekday}` : `0 ${hour} * * *`
    return {
      job,
      when,
      command,
      log,
      cronLine: `${cron} umask 077 && GWG_SEO_HOME=${sh(o.storeRoot)} ${command.map(sh).join(' ')} >> ${sh(log)} 2>&1 # gwg-seo ${o.project} ${job}`,
    }
  })
  return { kind: launchd ? ('launchd' as const) : ('cron' as const), jobs }
}

/** Opt-in: write plists and load them, or append crontab lines. */
export async function installSchedule(plan: ReturnType<typeof scheduleFiles>) {
  const done: string[] = []
  if (plan.kind === 'launchd') {
    for (const j of plan.jobs) {
      if (!j.file) continue
      await mkdir(join(j.file.path, '..'), { recursive: true })
      const existing = await lstat(j.file.path).catch((e) => {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw e
      })
      if (existing && !existing.isFile())
        throw new GwgError(
          'UNSAFE_SCHEDULE',
          'Refusing to replace a symlink or special file.',
        )
      const temp = `${j.file.path}.${randomUUID()}.tmp`
      await writeFile(temp, j.file.content, { flag: 'wx', mode: 0o600 })
      await rename(temp, j.file.path)
      try {
        execFileSync('launchctl', ['unload', j.file.path], { stdio: 'ignore' })
      } catch {
        // Not loaded yet.
      }
      execFileSync('launchctl', ['load', '-w', j.file.path], {
        stdio: 'ignore',
      })
      done.push(j.file.path)
    }
    return { installed: done }
  }
  let current = ''
  try {
    current = execFileSync('crontab', ['-l'], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    const e = error as { status: number; stderr?: string }
    if (e.status !== 1 || !/^no crontab for /im.test(e.stderr ?? ''))
      throw new GwgError(
        'CRONTAB_READ',
        'Could not read the current crontab. No jobs were written.',
      )
  }
  const lines = plan.jobs.map((j) => j.cronLine as string)
  const marker = (l: string) => l.slice(l.lastIndexOf('# gwg-seo '))
  const kept = current
    .split('\n')
    .filter((l) => l && !lines.some((n) => l.endsWith(marker(n))))
  execFileSync('crontab', ['-'], {
    input: `${[...kept, ...lines].join('\n')}\n`,
  })
  return { installed: lines }
}

type Runner = (id: string, params: unknown, ctx: RunContext) => Promise<Report>

type Status = Report['coverage']['status'] | 'skipped' | 'failed'
type Step = {
  report: string
  status: Status
  summary?: string
  error?: string
  sources?: { id: string; status: Status }[]
  gaps?: number
  notes?: number
  nextStep?: string
}

// Internal metadata lets progress qualify its webhook before it leaves this process.
// Never add endpoint credentials, arbitrary report text or findings to this metadata.
const scheduling = Symbol('gwg-seo-schedule')
type JobContext = RunContext & {
  [scheduling]?: {
    job: 'daily' | 'weekly'
    previous: Pick<Step, 'report' | 'status'>[]
    accepts: (url: string) => boolean
  }
}
export const scheduledEvidence = (ctx: RunContext) =>
  (ctx as JobContext)[scheduling]

const sourceIds = new Set([
  'site.seo-audit',
  'index.inspect',
  'reporting.action-list',
])
const isStatus = (s: string): s is Status =>
  ['complete', 'partial', 'unavailable', 'failed', 'skipped'].includes(s)
const retry = (report: string, daily: boolean) =>
  daily
    ? 'Check Search Console access, exact conversion or high-value pages and inspection dates. Retry the daily check.'
    : report === 'issues.sync'
      ? 'Review source coverage in issues.sync before assuming an issue was fixed.'
      : report === 'issues.outcomes'
        ? 'Check shipped dates and pending windows in issues.outcomes. Preview with record false.'
        : 'Review the ledger, baseline dates and conversion coverage in reporting.progress.'

/** Run one scheduled job and collect alerts for stdout. */
export async function runScheduledJob(
  project: string,
  job: 'weekly' | 'daily',
  ctx: RunContext & { store: LocalStore },
  run: Runner,
) {
  const selection = await ctx.store.projectState(project)
  const p = selection.project
  const profile = await ctx.store.read<
    Approval & {
      scheduledNotifications?: boolean
      webhookUrl?: string
    }
  >(`profile-${project}`)
  const notify =
    profile?.scheduledNotifications === true && !!profile.webhookUrl
  const checkScope = measurementGuard(ctx.store, selection, profile ?? {})
  let interrupted = false
  const reviewScope =
    'Run gwg-seo project status PROJECT privately. Review saved measurements and the current approval before retrying the weekly job.'
  const steps: Step[] = []
  const alerts: string[] = []
  const step = async (id: string, params: Record<string, unknown>) => {
    const nextStep = retry(id, job === 'daily')
    if (interrupted) {
      steps.push({
        report: id,
        status: 'skipped',
        error: 'The project changed during this job.',
        nextStep: reviewScope,
      })
      return
    }
    try {
      if (job === 'weekly' && id !== 'issues.sync') await checkScope()
      const context: JobContext = {
        ...ctx,
        onImplementationTip: undefined,
        [scheduling]: {
          job,
          previous: steps.map(({ report, status }) => ({ report, status })),
          accepts: (url) => notify && url === profile?.webhookUrl,
        },
      }
      const r = await run(id, { project, ...params }, context)
      const d = r.data as {
        sources?: { id: string; status: string }[]
        webhook?: { delivered: boolean }
        canonicalWatch?: {
          baselines: number
          compared: number
          missing: number
          stale: number
          unchangedCrawl: number
          interrupted: number
          reviews: { id: string }[]
        }
        alerts?: { id: string; type: string; code: string }[]
        activity?: { shipped: number; verified: number; regressed: number }
        checkpointStatus?: { state?: string }
        conversionUpdates?: {
          conversion?: { delta?: number | null; retry?: boolean }
        }[]
        conversionGoal?: { observed?: boolean; limited?: boolean }
        controlSummary?: {
          available: number
          unavailable: number
          unmeasured?: number
        }
        issues?: { newCheckpoints?: { retry?: boolean }[] }[]
      }
      const sources = d.sources?.flatMap((s) =>
        sourceIds.has(s.id) && isStatus(s.status)
          ? [{ id: s.id, status: s.status }]
          : [],
      )
      const gaps = coverageGaps({
        ...r.coverage,
        reasons: r.coverage.reasons ?? [],
      }).length
      const status = r.coverage.status
      if (!isStatus(status)) throw new Error('invalid status')
      // Scheduled stdout and stderr persist on disk. Never include raw
      // report summaries, third-party messages, URL paths or credentials.
      const information: string[] = []
      if (status === 'unavailable')
        information.push('No usable report. No zero was inferred.')
      else if (id === 'issues.sync') {
        if (sources)
          information.push(...sources.map((s) => `${s.id} ${s.status}.`))
        information.push(`${d.alerts?.length ?? 0} recorded issue alerts.`)
        const watch = d.canonicalWatch
        if (watch) {
          const count = (n: number) =>
            Number.isSafeInteger(n) && n >= 0 ? n : 'unknown'
          information.push(
            `Google canonical checks recorded ${count(watch.baselines)} baselines, ${count(watch.compared)} newer comparisons, ${count(watch.unchangedCrawl)} unchanged crawl times, ${count(watch.missing)} missing observations, ${count(watch.stale)} rejected observations, ${count(watch.interrupted)} non-passing verdicts and ${count(watch.reviews.length)} reviews.`,
          )
        }
      } else if (id === 'issues.outcomes' && d.issues) {
        const checkpoints = d.issues.flatMap((i) => i.newCheckpoints ?? [])
        information.push(
          `${checkpoints.filter((c) => !c.retry).length} completed checkpoints, ${checkpoints.filter((c) => c.retry).length} pending.`,
        )
      } else if (d.activity) {
        const { shipped, verified, regressed } = d.activity
        if (
          [shipped, verified, regressed].every(
            (n) => Number.isSafeInteger(n) && n >= 0,
          )
        )
          information.push(
            `Ledger activity included ${shipped} shipped, ${verified} verified and ${regressed} regressed.`,
          )
      }
      if (
        status !== 'unavailable' &&
        d.controlSummary &&
        (id === 'issues.outcomes' || id === 'reporting.progress')
      ) {
        const { available, unavailable, unmeasured = 0 } = d.controlSummary
        if (
          [available, unavailable, unmeasured].every(
            (n) => Number.isSafeInteger(n) && n >= 0,
          )
        ) {
          information.push(
            `Page comparisons: ${available} available, ${unavailable} withheld, ${unmeasured} without search measurements.`,
          )
        }
      }
      // Avoid implying a completed deployment check also measured conversions.
      // Only aggregate coverage goes into durable job logs.
      if (status !== 'unavailable' && id === 'issues.outcomes') {
        if (d.checkpointStatus?.state === 'paused')
          information.push(
            'Organic checks paused. Review project status and confirm the current scope before resuming.',
          )
        if (
          d.checkpointStatus?.state === 'active' &&
          Array.isArray(d.conversionUpdates)
        ) {
          const checks = d.conversionUpdates
          const observed = checks.filter((c) =>
            Number.isSafeInteger(c.conversion?.delta),
          ).length
          const pending = checks.filter(
            (c) => c.conversion?.retry === true,
          ).length
          information.push(
            checks.length
              ? `Organic event comparisons this run: ${observed} measured, ${checks.length - observed} unknown, ${pending} pending retry.`
              : 'No new organic event comparisons this run.',
          )
        }
      }
      if (
        status !== 'unavailable' &&
        id === 'reporting.progress' &&
        d.conversionGoal
      ) {
        information.push(
          d.conversionGoal.observed !== true
            ? 'Weekly all-channel event count unavailable.'
            : d.conversionGoal.limited === false
              ? 'Weekly all-channel event count observed.'
              : 'Weekly all-channel event count covers limited rows.',
        )
      }
      const messages: string[] = []
      if (d.webhook && !d.webhook.delivered)
        messages.push(`${id}: webhook delivery failed`)
      if (status !== 'unavailable') {
        for (const item of d.canonicalWatch?.reviews ?? [])
          if (typeof item.id === 'string' && /^[a-f0-9]{12}$/.test(item.id))
            messages.push(
              `Canonical review ${item.id} (google-canonical-changed). Use issues.list with canonicalReviews true.`,
            )
        for (const a of d.alerts ?? [])
          if (
            /^[a-f0-9]{12}$/.test(a.id) &&
            ['new-error', 'regressed'].includes(a.type)
          )
            messages.push(
              `Issue ${a.id} ${a.type}${/^[a-z][a-z0-9-]{0,63}$/.test(a.code) ? ` (${a.code})` : ''}`,
            )
        for (const f of r.findings)
          if (f.code === 'fix-not-deployed')
            messages.push(
              `${f.code}: ${f.observation.match(/Issue [0-9a-f]{12}\b/)?.[0] ?? 'review issues.outcomes'}`,
            )
      }
      steps.push({
        report: id,
        status,
        gaps,
        notes: r.coverage.notes?.length ?? 0,
        ...(sources?.length ? { sources } : {}),
        summary: [`${status}.`, ...information].join(' '),
        ...(status !== 'complete' ? { nextStep } : {}),
      })
      alerts.push(...messages)
    } catch (error) {
      interrupted =
        job === 'weekly' &&
        error instanceof GwgError &&
        error.code === 'PROJECT_CHANGED'
      steps.push({
        report: id,
        status: 'failed',
        error: interrupted
          ? 'Project settings or approval changed or became unavailable.'
          : 'Run the report manually to inspect its coverage and configuration.',
        nextStep: interrupted ? reviewScope : nextStep,
      })
    }
  }
  if (job === 'weekly') {
    await step('issues.sync', { notify })
    await step('issues.outcomes', {})
    await step('reporting.progress', { notify })
  } else if (p.searchConsoleSite)
    await step('issues.sync', { sources: ['index.inspect'], notify })
  else
    steps.push({
      report: 'issues.sync',
      status: 'skipped',
      error: 'No Search Console property. Daily index checks need one.',
      nextStep: retry('issues.sync', true),
    })
  const status = steps.every((s) => s.status === 'complete')
    ? 'complete'
    : steps.some((s) => s.status === 'partial' || s.status === 'complete')
      ? 'partial'
      : 'unavailable'
  return {
    project,
    job,
    status,
    ranAt: (ctx.now ?? new Date()).toISOString(),
    steps,
    alerts,
    alertsFile: join(ctx.store.root, `alerts-${project}.json`),
  }
}
