import { spawn } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { constants, existsSync } from 'node:fs'
import { access, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mainSkill, packageVersion } from './install.js'
import { GwgError } from './model.js'
import type { LocalStore } from './store.js'
import { isCodingAgent, off, on } from './telemetry.js'

/**
 * Says when a newer release exists, and installs it when someone asks.
 *
 * The check is one plain request to npm, at most once per UTC day, and only
 * after a report that used the network itself. It sends no ID, no installed
 * version and nothing about the report. Nothing is updated until a person or
 * their agent runs `gwg-seo update`.
 */
const packageName = '@getwickedgrowth/seo'
const latestUrl = 'https://registry.npmjs.org/@getwickedgrowth%2Fseo/latest'
const record = 'update-check'
const checkTimeoutMs = 1500
const installTimeoutMs = 300_000
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))

type Env = Record<string, string | undefined>
export type InstallKind = 'global' | 'npx' | 'project' | 'source'

/** How this copy got here, read from its path alone so a report never waits. */
export function installKind(
  root = packageRoot,
  exists: (path: string) => boolean = existsSync,
): InstallKind {
  const modules = dirname(dirname(root))
  if (basename(modules) !== 'node_modules') return 'source'
  const owner = dirname(modules)
  if (basename(dirname(owner)) === '_npx') return 'npx'
  // npm keeps no package.json beside its global node_modules.
  return exists(join(owner, 'package.json')) ||
    root.includes(`${sep}.pnpm${sep}`)
    ? 'project'
    : 'global'
}

const advice: Record<Exclude<InstallKind, 'source'>, string> = {
  global: 'To update, run `gwg-seo update`.',
  npx: `To update, use \`npx ${packageName}@latest\`.`,
  project: `To update, run \`npm install ${packageName}@latest\` in the project that uses it.`,
}

// Agents read the notice, so a registry answer must be a plain x.y.z release.
const release = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/

/** True for a later x.y.z release. Anything else is never newer. */
export function isNewer(latest: string, current: string) {
  const a = release.exec(latest)
  const b = release.exec(current)
  if (!a || !b) return false
  for (const part of [1, 2, 3])
    if (a[part] !== b[part]) return Number(a[part]) > Number(b[part])
  return false
}

export type UpdateOptions = {
  env?: Env
  fetch?: typeof globalThis.fetch
  now?: number
  kind?: InstallKind
  version?: string
  /** Who will read the notice. Without a reader nothing is requested. */
  reader?: 'agent' | 'person' | 'nobody'
  /** The running process keeps the old version until it restarts. */
  restart?: boolean
}

function silenced(env: Env) {
  return (
    off(env.GWG_SEO_UPDATE_CHECK) ||
    on(env.NO_UPDATE_NOTIFIER) ||
    on(env.DO_NOT_TRACK) ||
    on(env.CI) ||
    !!env.NODE_TEST_CONTEXT
  )
}

/** One line about a newer release, or undefined. Never throws. */
export async function updateNotice(
  store: LocalStore,
  options: UpdateOptions = {},
) {
  const env = options.env ?? process.env
  try {
    const kind = options.kind ?? installKind()
    const reader =
      options.reader ??
      (isCodingAgent(env)
        ? 'agent'
        : process.stderr.isTTY
          ? 'person'
          : 'nobody')
    if (kind === 'source' || reader === 'nobody' || silenced(env)) return
    const day = Math.floor((options.now ?? Date.now()) / 86_400_000)
    const saved = await store
      .read<{ day?: unknown }>(record)
      .catch(() => undefined)
    if (saved?.day === day) return
    // Saved before the request, so a slow network cannot repeat it all day.
    await store.write(record, { day })
    const response = await (options.fetch ?? globalThis.fetch)(
      env.GWG_SEO_UPDATE_URL || latestUrl,
      {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(checkTimeoutMs),
      },
    )
    if (!response.ok) {
      await response.body?.cancel()
      return
    }
    const latest = ((await response.json()) as { version?: unknown }).version
    const current = options.version ?? (await packageVersion())
    if (typeof latest !== 'string' || !isNewer(latest, current)) return
    // Agents tend to leave the line out of their answer unless it says who it is for.
    return `${reader === 'agent' ? 'Tell the user: ' : ''}GWG SEO ${latest} is out. You have ${current}. ${advice[kind]}${options.restart ? ' Then restart your agent.' : ''}`
  } catch {
    return
  }
}

// Node announces every request made with fetch or with http and https.
const requests = ['undici:request:create', 'http.client.request.start']

/**
 * Call before a report, then call the result once it has finished. A run that
 * made no request of its own stays offline: it is never followed by a check.
 */
export function watchForUpdate(store: LocalStore, options?: UpdateOptions) {
  let online = false
  const seen = () => {
    online = true
  }
  for (const channel of requests) subscribe(channel, seen)
  return async () => {
    for (const channel of requests) unsubscribe(channel, seen)
    return online ? updateNotice(store, options) : undefined
  }
}

function start(command: 'npm' | 'npx', args: string[], show: boolean) {
  return new Promise<{ code: number | null; output: string }>(
    (resolve, reject) => {
      // The home directory keeps a project's .npmrc out of a global install.
      const options = {
        cwd: homedir(),
        stdio: ['ignore', show ? 2 : 'pipe', show ? 2 : 'ignore'] as (
          | 'ignore'
          | 'pipe'
          | number
        )[],
        timeout: installTimeoutMs,
      }
      // Both are .cmd files on Windows and need a shell. Every argument is
      // fixed text or a checked x.y.z version, so there is nothing to escape.
      const child =
        process.platform === 'win32'
          ? spawn([command, ...args].join(' '), { ...options, shell: true })
          : spawn(command, args, options)
      let output = ''
      child.stdout?.setEncoding('utf8').on('data', (text: string) => {
        if (output.length < 100_000) output += text
      })
      child.once('error', reject)
      child.once('close', (code) => resolve({ code, output }))
    },
  )
}

async function updateSkill() {
  const args = [
    '-y',
    'skills@latest',
    'update',
    mainSkill,
    '--global',
    '--yes',
    '--json',
  ]
  try {
    const { output } = await start('npx', args, false)
    const [found] = JSON.parse(output) as { status?: unknown }[]
    if (!found) return { name: mainSkill, status: 'not_installed_globally' }
    if (typeof found.status === 'string' && /^[a-z_]{1,30}$/.test(found.status))
      return { name: mainSkill, status: found.status }
  } catch {}
  return { name: mainSkill, status: 'failed' }
}

/** Install the newest release over this global copy and refresh its skill. */
export async function updateInstalled(kind = installKind()) {
  if (kind !== 'global')
    throw new GwgError(
      'UPDATE_MANUAL',
      kind === 'source'
        ? 'This copy runs from a source checkout. Update it with git, then build it again.'
        : `This copy ${kind === 'npx' ? 'runs through npx' : 'belongs to a project'}, so nothing was changed. ${advice[kind]}`,
    )
  const again = `npm install --global ${packageName}@latest`
  const found = await start('npm', ['root', '--global'], false).catch(() => {
    throw new GwgError(
      'UPDATE_NPM',
      `Could not start npm. Nothing was changed. To update by hand, run ${again}`,
    )
  })
  const folder = await realpath(found.output.trim()).catch(() => '')
  if (folder !== (await realpath(dirname(dirname(packageRoot)))))
    throw new GwgError(
      'UPDATE_MANUAL',
      `This copy is in ${packageRoot}, which is not the folder npm installs global packages in. Nothing was changed. Update it with the tool that installed it.`,
    )
  const from = await packageVersion()
  const answer = await start(
    'npm',
    ['view', `${packageName}@latest`, 'version', '--json'],
    false,
  )
  const latest = answer.output.trim().replace(/^"|"$/g, '')
  if (!release.test(latest))
    throw new GwgError(
      'UPDATE_CHECK',
      'npm did not say which version is the newest. Nothing was changed. Check the connection and try again.',
    )
  // npm would also install an older release, so ask it only for a newer one.
  const newer = isNewer(latest, from)
  if (newer) {
    await access(dirname(packageRoot), constants.W_OK).catch(() => {
      throw new GwgError(
        'UPDATE_PERMISSION',
        `Your account cannot write to ${folder}. Nothing was changed. Update it the way you installed it: ${again}`,
      )
    })
    const spec = `${packageName}@${latest}`
    const { code } = await start(
      'npm',
      ['install', '--global', spec, '--no-fund', '--no-audit'],
      true,
    )
    if (code !== 0 || (await packageVersion().catch(() => '')) !== latest)
      throw new GwgError(
        'UPDATE_FAILED',
        `npm could not finish the update. Its message is above. To try again, run ${again}`,
      )
  }
  const skill = await updateSkill()
  return {
    tool: {
      name: packageName,
      from,
      to: newer ? latest : from,
      status: newer ? 'updated' : 'up_to_date',
    },
    skill,
    ...(skill.status === 'failed'
      ? { retry: `npx skills update ${mainSkill} --global` }
      : {}),
    ...(newer
      ? { next: 'Restart any agent that runs gwg-seo as an MCP server.' }
      : {}),
  }
}
