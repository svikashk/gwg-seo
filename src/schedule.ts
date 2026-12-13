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
import { GwgError, type Report } from './model.js'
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

/** Run one scheduled job and collect alerts for stdout. */
export async function runScheduledJob(
  project: string,
  job: 'weekly' | 'daily',
  ctx: RunContext & { store: LocalStore },
  run: Runner,
) {
  const p = await ctx.store.project(project)
  const profile = await ctx.store.read<{
    scheduledNotifications?: boolean
    webhookUrl?: string
  }>(`profile-${project}`)
  const notify =
    profile?.scheduledNotifications === true && !!profile.webhookUrl
  const steps: {
    report: string
    status: string
    summary?: string
    error?: string
  }[] = []
  const alerts: string[] = []
  const step = async (id: string, params: Record<string, unknown>) => {
    try {
      const r = await run(id, { project, ...params }, ctx)
      const d = r.data as {
        summary?: string
        webhook?: { delivered: boolean }
        alerts?: { id: string; type: string; code: string }[]
      }
      // Scheduled stdout and stderr persist on disk. Never include query
      // strings, raw findings, source response bodies or webhook tokens.
      steps.push({
        report: id,
        status: r.coverage.status,
        summary: d.summary?.split('\n')[0],
      })
      if (d.webhook && !d.webhook.delivered)
        alerts.push(`${id}: webhook delivery failed`)
      for (const a of d.alerts ?? [])
        alerts.push(`Issue ${a.id} ${a.type} (${a.code})`)
      for (const f of r.findings)
        if (f.code === 'fix-not-deployed')
          alerts.push(
            `${f.code}: ${f.observation.match(/Issue [0-9a-f]{12}/)?.[0] ?? 'review issues.outcomes'}`,
          )
    } catch {
      steps.push({
        report: id,
        status: 'failed',
        error:
          'Run the report manually to inspect its coverage and configuration.',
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
      error: 'No Search Console property; daily index checks need one.',
    })
  return {
    project,
    job,
    ranAt: (ctx.now ?? new Date()).toISOString(),
    steps,
    alerts,
    alertsFile: join(ctx.store.root, `alerts-${project}.json`),
  }
}
