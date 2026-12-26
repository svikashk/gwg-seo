#!/usr/bin/env node
import {
  access,
  appendFile,
  constants,
  lstat,
  open,
  readFile,
  realpath,
  stat,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { configureCheckpoints } from './checkpoint-setup.js'
import { configureConversions } from './conversion-setup.js'
import { loginGoogle } from './google.js'
import {
  eligibleForTip,
  offerImplementationHelp,
} from './implementation-help.js'
import { importSearchCsv } from './import.js'
import { installSkill, mcpConfig, packageVersion } from './install.js'
import { lightLine } from './light-line.js'
import { serveMcp } from './mcp.js'
import { encoded, failure, GwgError, type Report, webUrl } from './model.js'
import { today } from './priority-setup.js'
import {
  describeReport,
  discoverReports,
  listReports,
  runReport,
} from './registry.js'
import { type ExportFormat, renderReport } from './render.js'
import { briefReport } from './report-brief.js'
import {
  checkRegression,
  editContent,
  issueTicket,
  ledgerIssue,
} from './review.js'
import { installSchedule, runScheduledJob, scheduleFiles } from './schedule.js'
import { compareReports, LocalStore } from './store.js'
import {
  isCodingAgent,
  recordRun,
  setTelemetry,
  telemetryStatus,
} from './telemetry.js'
import { updateInstalled, watchForUpdate } from './update.js'

const help = `GWG SEO: SEO and AI search toolkit for you and your AI agent

  gwg-seo start                         Interactive page audit
  gwg-seo audit <url>                   Inspect one page
  gwg-seo crawl <url>                   Crawl same-origin pages
  gwg-seo reports list [--query <terms>] [--view brief]   Find reports locally
  gwg-seo reports describe <id>         Read an input schema
  gwg-seo reports run <id> --params '{}' Run a report
  gwg-seo project add <name> --url <url> Save a local project
  gwg-seo project remove <name>         Keep history and disable scheduled notifications
  gwg-seo project list|show [name]
  gwg-seo project status <name>         Inspect saved GA4 choices offline
  gwg-seo project checkpoints <name> [--clear]   Set up organic GA4 outcome checks
  gwg-seo project today <name>               Choose the outcome for today's priorities
  gwg-seo project conversions <name>         Choose a GA4 event with a preview
    [--property ID] [--event NAME] [--label TEXT] [--confirm] or --clear --confirm
  gwg-seo auth login --client <file>    Google Desktop OAuth client JSON
  gwg-seo auth status|logout
  gwg-seo import <csv> --site <property> --start-date <date> --end-date <date>
  gwg-seo snapshots list|show|diff [ids]
  gwg-seo mcp config|serve              MCP stdio integration
  gwg-seo skill install --to <directory>
  gwg-seo snapshots gate <before> <after> [--strict]  Exit 2 on new errors, 3 if inconclusive
  gwg-seo issue ticket <id> --project <name>  Export a Markdown ticket
  gwg-seo issue edit <id> --project <name> --params '<JSON>' [--approve <digest>]
  gwg-seo schedule --project <name> [--install]  Print (or install) weekly and daily jobs
  gwg-seo schedule run --project <name> --job weekly|daily
  gwg-seo doctor                       Inspect local setup without a network call
  gwg-seo telemetry status|on|off      Anonymous usage counts (on by default)
  gwg-seo update                       Install the newest version and refresh the skill

Report options:
  --project <name>  --params <json>  --url <url>
  --params-stdin    Read report JSON from standard input instead of command arguments
  --site <Search Console property>  --property <GA4 property ID>
  --start-date YYYY-MM-DD  --end-date YYYY-MM-DD
  --max-pages <1..500>  --max-depth <0..10>  --max-rows <1..10000>
  --max-urls <1..10000>  --dimensions query,page
  --format json|html|markdown|csv|evidence-csv  --output <new-file>  --save
  --view brief  Compact JSON only. A saved snapshot keeps the full report.
  csv exports one table. evidence-csv keeps coverage and typed values with paths.
  --allow-private  Explicitly permit private/local network addresses
  --allow-files    (mcp serve) let MCP clients run reports that read local files

Reports are JSON by default. Errors are JSON on stderr with a nonzero exit.
--save stores a local snapshot. Output files are created without overwriting.
Google calls need configured credentials. Website audits need none.
GWG_SEO_TIPS=0 hides occasional implementation tips in interactive terminals, and the light
line after a clean link check.
Reports you run in a terminal, except setup.status, send anonymous usage counts (report ID,
version, OS, outcome), never URLs, keywords, or output. Runs by coding agents, mcp serve,
scripts and CI send nothing. Disable: gwg-seo telemetry off,
GWG_SEO_TELEMETRY=0, or DO_NOT_TRACK=1.
At most once a day, after a report that used the network, gwg-seo asks npm whether a newer
version exists and says so on stderr. It sends nothing about you or the site.
GWG_SEO_UPDATE_CHECK=0 turns that off.
`
/** Kept for the error JSON when a report fails, which a newer release may fix. */
let newerRelease: string | undefined
async function main() {
  const {
    values: flags,
    positionals: args,
    tokens,
  } = parseArgs({
    tokens: true,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      params: { type: 'string' },
      'params-stdin': { type: 'boolean' },
      url: { type: 'string' },
      site: { type: 'string' },
      property: { type: 'string' },
      event: { type: 'string' },
      label: { type: 'string' },
      clear: { type: 'boolean' },
      confirm: { type: 'boolean' },
      project: { type: 'string' },
      'start-date': { type: 'string' },
      'end-date': { type: 'string' },
      'max-pages': { type: 'string' },
      'max-depth': { type: 'string' },
      'max-rows': { type: 'string' },
      'max-urls': { type: 'string' },
      dimensions: { type: 'string' },
      format: { type: 'string' },
      view: { type: 'string' },
      query: { type: 'string' },
      output: { type: 'string' },
      save: { type: 'boolean' },
      'allow-private': { type: 'boolean' },
      'allow-files': { type: 'boolean' },
      to: { type: 'string' },
      client: { type: 'string' },
      job: { type: 'string' },
      install: { type: 'boolean' },
      weekday: { type: 'string' },
      hour: { type: 'string' },
      approve: { type: 'string' },
      strict: { type: 'boolean' },
    },
  })
  const [command, action, name, extra] = args,
    store = new LocalStore()
  if (flags.version) {
    process.stdout.write(`${await packageVersion()}\n`)
    return
  }
  if (flags.help || !command) {
    process.stdout.write(help)
    return
  }
  const requireValue = (value: string | undefined, label: string) => {
    if (!value) throw new GwgError('ARGUMENT_REQUIRED', `Provide ${label}.`)
    return value
  }
  const exact = (count: number) => {
    if (args.length !== count)
      throw new GwgError(
        'ARGUMENT_COUNT',
        `Expected ${count} command arguments. Run gwg-seo --help.`,
      )
  }
  // parseArgs normally keeps the last occurrence. A conflicting choice
  // could otherwise save a different project or event than the user saw.
  const suppliedOptions = new Map<string, string>()
  for (const token of tokens) {
    if (token.kind !== 'option' || typeof token.value !== 'string') continue
    if (
      ![
        'project',
        'event',
        'label',
        'property',
        'site',
        'url',
        'params',
        'start-date',
        'end-date',
      ].includes(token.name)
    )
      continue
    if (
      suppliedOptions.has(token.name) &&
      suppliedOptions.get(token.name) !== token.value
    )
      throw new GwgError(
        'INVALID_INPUT',
        `Conflicting --${token.name} options. Supply a single value.`,
      )
    suppliedOptions.set(token.name, token.value)
  }
  if (
    command === 'project' &&
    flags.project !== undefined &&
    flags.project !== name
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use one project name. The positional name and --project differ.',
    )
  if (
    command === 'project' &&
    (action === 'add' || action === 'conversions') &&
    (flags.params !== undefined || flags['params-stdin'])
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use --property, --event and --label for project setup. JSON parameters belong to reports run.',
    )
  if (
    command === 'project' &&
    (action === 'add' || action === 'conversions') &&
    flags.event !== undefined &&
    !flags.event.trim()
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use the exact GA4 event name or omit --event to review options.',
    )
  const format = flags.format ?? 'json'
  if (!['json', 'html', 'markdown', 'csv', 'evidence-csv'].includes(format))
    throw new GwgError(
      'FORMAT',
      'Use json, html, markdown, csv or evidence-csv.',
    )
  const reportCommand =
    ['audit', 'crawl', 'start', 'import'].includes(command ?? '') ||
    (command === 'project' && (action === 'today' || action === 'status')) ||
    (command === 'reports' && action === 'run') ||
    (command === 'snapshots' && action === 'show')
  const listing = command === 'reports' && action === 'list'
  if (flags.query !== undefined && !listing)
    throw new GwgError(
      'INVALID_INPUT',
      'Use --query only with reports list. Provide report parameters via --params.',
    )
  if (
    flags.view !== undefined &&
    (!['brief', 'full'].includes(flags.view) ||
      (!reportCommand && !listing) ||
      format !== 'json')
  )
    throw new GwgError(
      'VIEW',
      'Use --view brief or full with reports list or a JSON report such as reports run or snapshots show.',
    )
  if (format === 'evidence-csv' && !reportCommand)
    throw new GwgError(
      'FORMAT',
      'Use evidence-csv with a report or snapshots show.',
    )
  // Fail before running a paid or stateful report for an unusable path.
  // The write still uses exclusive creation to handle a race after preflight.
  if ((reportCommand || command === 'project') && flags.output !== undefined) {
    if (!flags.output)
      throw new GwgError('OUTPUT_PATH', 'Provide a new filename for --output.')
    const exists = await lstat(flags.output).then(
      () => true,
      (e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return false
        throw new GwgError(
          'OUTPUT_PATH',
          'Cannot inspect the output path. Choose a new file in a writable directory.',
        )
      },
    )
    if (exists)
      throw new GwgError(
        'OUTPUT_EXISTS',
        'Output already exists. Choose a new filename. The report did not run.',
      )
    try {
      const dir = dirname(flags.output)
      if (!(await stat(dir)).isDirectory()) throw new Error()
      await access(dir, constants.W_OK | constants.X_OK)
    } catch {
      throw new GwgError(
        'OUTPUT_PATH',
        'Choose an existing writable directory. The report did not run.',
      )
    }
  }
  async function emit(value: unknown, isReport = false) {
    let text: string
    if (isReport) {
      const r = value as Report
      if (flags.save) {
        const id = await store.save(r)
        process.stderr.write(`Saved ${id}\n`)
      }
      text =
        flags.view === 'brief'
          ? JSON.stringify(briefReport(r))
          : renderReport(r, format as ExportFormat)
      if (
        format === 'csv' &&
        (r.coverage.status !== 'complete' || r.coverage.reasons.length)
      ) {
        process.stderr.write(
          `Coverage: ${r.coverage.status}. This table omits coverage details. For limits and methods use --format evidence-csv or JSON.\n`,
        )
      }
    } else text = encoded(value)
    if (flags.output) {
      try {
        const file = await open(flags.output, 'wx', 0o600)
        try {
          await file.writeFile(`${text}\n`)
        } finally {
          await file.close()
        }
      } catch {
        throw new GwgError(
          'OUTPUT_WRITE',
          'Could not write a complete new file. Check the directory, free space and saved snapshots before repeating any operation.',
        )
      }
      process.stderr.write(`Wrote ${flags.output}\n`)
    } else process.stdout.write(`${text}\n`)
    if (
      isReport &&
      (command === 'start' ||
        command === 'audit' ||
        command === 'crawl' ||
        (command === 'reports' && action === 'run') ||
        (command === 'project' && action === 'today')) &&
      !flags.output &&
      !flags.save &&
      !flags.format &&
      !flags.view &&
      !flags['params-stdin'] &&
      eligibleForTip(value as Report)
    )
      await offerImplementationHelp(store)
  }
  async function run(id: string, url?: string) {
    let params: Record<string, unknown> = {}
    let raw = flags.params
    if (flags['params-stdin']) {
      if (raw !== undefined || process.stdin.isTTY)
        throw new GwgError(
          'PARAMS_JSON',
          'Pipe one JSON object to --params-stdin and omit --params.',
        )
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of process.stdin) {
        size += chunk.length
        if (size > 10000000)
          throw new GwgError(
            'INPUT_LIMIT',
            'Keep the report input under 10 MB.',
          )
        chunks.push(chunk)
      }
      raw = Buffer.concat(chunks).toString('utf8')
    }
    if (raw !== undefined) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          throw new Error()
        params = parsed as Record<string, unknown>
      } catch {
        throw new GwgError('PARAMS_JSON', '--params must be a JSON object.')
      }
    }
    for (const [key, value] of Object.entries({
      project: flags.project,
      property: flags.property,
      eventName: flags.event,
      site: flags.site,
      url: url ?? flags.url,
      startDate: flags['start-date'],
      endDate: flags['end-date'],
    })) {
      if (
        value !== undefined &&
        Object.hasOwn(params, key) &&
        params[key] !== value
      )
        throw new GwgError(
          'INVALID_INPUT',
          `Conflicting ${key} in report parameters and command options. Supply one value.`,
        )
    }
    const schema = describeReport(id).inputSchema,
      properties = schema.properties ?? {}
    if (flags.project && id === 'setup.status') params.project = flags.project
    else if (flags.project) {
      const p = await store.project(flags.project)
      if (
        Object.hasOwn(properties, 'project') &&
        !Object.hasOwn(params, 'project')
      )
        params.project = p.name
      for (const [key, value] of Object.entries({
        url: p.url,
        site:
          (id.startsWith('crm.') && params.offline) ||
          (id === 'search.agent-queries' &&
            (params.review !== undefined || params.sourceCsv !== undefined))
            ? undefined
            : p.searchConsoleSite,
        property: p.analyticsProperty,
      }))
        if (
          Object.hasOwn(properties, key) &&
          !Object.hasOwn(params, key) &&
          value !== undefined
        )
          params[key] = value
    }
    const supplied: Record<string, unknown> = {
      url: url ?? flags.url,
      site: flags.site,
      property: flags.property,
      eventName: flags.event,
      startDate: flags['start-date'],
      endDate: flags['end-date'],
      dimensions: flags.dimensions?.split(','),
    }
    for (const [cli, key] of [
      ['max-pages', 'maxPages'],
      ['max-depth', 'maxDepth'],
      ['max-rows', 'maxRows'],
      ['max-urls', 'maxUrls'],
    ] as const)
      if (flags[cli] !== undefined) supplied[key] = Number(flags[cli])
    for (const [key, value] of Object.entries(supplied))
      if (value !== undefined) params[key] = value
    const started = performance.now()
    const afterRun = watchForUpdate(store)
    let result: Report
    try {
      result = await runReport(id, params, {
        network: { allowPrivate: flags['allow-private'] },
        google: { store },
        store,
        allowFiles: true,
      })
    } catch (error) {
      const notice = afterRun()
      await usage(id, false, started, error)
      newerRelease = await notice
      throw error
    }
    const notice = afterRun()
    const say = async () => {
      const line = await notice
      if (line) process.stderr.write(`${line}\n`)
    }
    // Agents cut long output at the end. In a terminal the end stays in view.
    const agent = isCodingAgent(process.env)
    if (agent) await say()
    await emit(result, true)
    const light = lightLine(result)
    if (light) process.stderr.write(`${light}\n`)
    await usage(id, true, started)
    if (!agent) await say()
  }
  async function usage(
    id: string,
    ok: boolean,
    started: number,
    error?: unknown,
  ) {
    if (id === 'setup.status') return
    await recordRun(store, {
      report: id,
      version: await packageVersion(),
      ok,
      error,
      ms: performance.now() - started,
    })
  }
  if (command === 'audit' || command === 'crawl') {
    if (args.length > 2) exact(2)
    await run(command === 'audit' ? 'page.audit' : 'site.crawl', action)
    return
  }
  if (command === 'reports') {
    if (action === 'list') {
      exact(2)
      await emit(
        discoverReports({
          query: flags.query,
          view: flags.view === 'brief' ? 'brief' : 'full',
        }),
      )
      return
    }
    if (action === 'describe') {
      exact(3)
      await emit(describeReport(requireValue(name, 'report ID')))
      return
    }
    if (action === 'run') {
      exact(3)
      await run(requireValue(name, 'report ID'))
      return
    }
  }
  if (command === 'start') {
    exact(1)
    if (!process.stdin.isTTY) {
      process.stdout.write(help)
      return
    }
    const prompt = createInterface({
      input: process.stdin,
      output: process.stderr,
    })
    let url: string
    try {
      url = await prompt.question('Website URL to inspect: ')
    } finally {
      prompt.close()
    }
    await run('page.audit', url.trim())
    return
  }
  async function setupGoal(project: string, offer = false) {
    const prompt =
      process.stdin.isTTY && process.stderr.isTTY && !flags.confirm
        ? createInterface({ input: process.stdin, output: process.stderr })
        : undefined
    try {
      if (
        offer &&
        (!prompt ||
          !/^y(es)?$/i.test(
            (
              await prompt.question(
                'Choose which completed action to track? I can read this GA4 property’s recent event names and counts. [y/N] ',
              )
            ).trim(),
          ))
      )
        return
      return await configureConversions(
        {
          project,
          property: flags.property,
          eventName: flags.event,
          label: flags.label,
          clear: flags.clear,
          confirm: flags.confirm,
          ask: prompt ? (question) => prompt.question(question) : undefined,
        },
        { store, google: { store } },
      )
    } finally {
      prompt?.close()
    }
  }
  if (command === 'project') {
    if (action === 'status') {
      exact(3)
      if (
        Object.keys(flags).some(
          (key) => !['view', 'format', 'output', 'save'].includes(key),
        )
      )
        throw new GwgError(
          'INVALID_INPUT',
          'Project status reads local settings only. Use the project name and optional --view, --format, --output or --save.',
        )
      await emit(
        await runReport(
          'setup.status',
          { project: requireValue(name, 'project name'), localOnly: true },
          { store },
        ),
        true,
      )
      return
    }
    if (action === 'today' || action === 'checkpoints') {
      exact(3)
      const prompt =
        process.stdin.isTTY && process.stderr.isTTY
          ? createInterface({ input: process.stdin, output: process.stderr })
          : undefined
      try {
        if (action === 'checkpoints') {
          await emit(
            await configureCheckpoints(
              store,
              requireValue(name, 'project name'),
              !!flags.clear,
              prompt ? (q) => prompt.question(q) : undefined,
            ),
          )
          return
        }
        const result = await today(
          requireValue(name, 'project name'),
          { store, google: { store } },
          prompt ? (q) => prompt.question(q) : undefined,
        )
        await emit(result, true)
      } finally {
        prompt?.close()
      }
      return
    }
    if (action === 'conversions') {
      exact(3)
      await emit(await setupGoal(requireValue(name, 'project name')))
      return
    }
    if (action === 'list') {
      exact(2)
      await emit(await store.projects())
      return
    }
    if (action === 'show') {
      exact(3)
      await emit(await store.project(requireValue(name, 'project name')))
      return
    }
    if (action === 'add') {
      exact(3)
      const projectName = requireValue(name, 'project name')
      const url = requireValue(flags.url, '--url')
      if (
        flags.clear ||
        ((flags.event || flags.label || flags.confirm) && !flags.property) ||
        ((flags.label || flags.confirm) && !flags.event)
      )
        throw new GwgError(
          'INVALID_INPUT',
          'For conversion setup with project add, supply --property and --event. Use project conversions to clear a choice.',
        )
      const old = await store.read<import('./store.js').Project>(
        `project-${projectName}`,
      )
      if (flags.property !== undefined && !/^\d{1,20}$/.test(flags.property))
        throw new GwgError(
          'INVALID_PROPERTY',
          'Choose a numeric GA4 property ID.',
        )
      if (flags.site !== undefined && !flags.site.trim())
        throw new GwgError(
          'INVALID_INPUT',
          'Supply a Search Console property or omit --site.',
        )
      if (old && (old.name !== projectName || old.url !== webUrl(url)))
        throw new GwgError(
          'PROJECT_CHANGED',
          'That project already points to a different URL or name. Inspect it with project show or choose a new name to keep its history separate.',
        )
      if (old && flags.event) {
        // Configure against the original record. No field is replaced on
        // cancellation, an unobserved event, a failed read, or a dry preview.
        const result = await setupGoal(projectName)
        if (!result?.saved) {
          await emit(result)
          return
        }
        const updated = await store.project(projectName)
        const saved =
          flags.site === undefined
            ? updated
            : await store.putProject({
                ...updated,
                searchConsoleSite: flags.site,
              })
        await emit({ ...saved, checkpointStatus: result.checkpointStatus })
        return
      }
      if (
        old?.analyticsProperty &&
        flags.property &&
        old.analyticsProperty !== flags.property
      )
        throw new GwgError(
          'INVALID_INPUT',
          'This project already has a different GA4 property. Use project conversions with --property and --event to preview the replacement before saving.',
        )
      const created = await store.putProject({
        ...old,
        name: projectName,
        url,
        searchConsoleSite: flags.site ?? old?.searchConsoleSite,
        analyticsProperty: flags.property ?? old?.analyticsProperty,
      })
      if (flags.property && (!created.conversionEvent || flags.event)) {
        let result: Awaited<ReturnType<typeof setupGoal>>
        try {
          result = await setupGoal(projectName, !flags.event)
        } catch (error) {
          const recovery = `Project saved. Conversion setup was unavailable. Retry with gwg-seo project conversions ${projectName}.`
          if (flags.event) {
            const detail = failure(error)
            throw new GwgError(detail.code, `${detail.message} ${recovery}`)
          }
          process.stderr.write(`${recovery}\n`)
          await emit(created)
          return
        }
        if (result?.saved) {
          await emit({
            ...(await store.project(projectName)),
            checkpointStatus: result.checkpointStatus,
          })
          return
        }
        // Keep the initial project fields for existing CLI consumers and
        // return the same preview as a subsequent run. A missing or declined
        // event must never be mistaken for a saved conversionEvent.
        if (result && 'eventName' in result) {
          await emit({ ...created, ...result, projectCreated: !old })
          return
        }
        process.stderr.write(
          `Choose a GA4 conversion event with gwg-seo project conversions ${projectName}.\n`,
        )
      }
      await emit(created)
      return
    }
    if (action === 'remove') {
      exact(3)
      await store.retireProject(requireValue(name, 'project name'))
      await emit({ removed: name })
      return
    }
  }
  if (command === 'auth') {
    exact(2)
    if (action === 'logout') {
      await store.remove('google-auth')
      await emit({
        removed: true,
        note: 'Local OAuth credentials removed. Environment credentials and Google account grants are unchanged.',
      })
      return
    }
    if (action === 'status') {
      await emit({
        savedOAuth: !!(await store.read('google-auth')),
        environmentToken: !!process.env.GWG_GOOGLE_ACCESS_TOKEN,
        serviceAccountFile: !!process.env.GOOGLE_APPLICATION_CREDENTIALS,
        note: 'Configuration presence only. Credentials were not verified.',
      })
      return
    }
    if (action === 'login') {
      const path = requireValue(
        flags.client,
        '--client pointing to a Google Desktop OAuth client JSON file',
      )
      if ((await stat(path)).size > 64000)
        throw new GwgError('CLIENT_FILE', 'Client JSON must be under 64 KB.')
      let data: { installed?: { client_id?: string; client_secret?: string } }
      try {
        data = JSON.parse(await readFile(path, 'utf8'))
      } catch {
        throw new GwgError('CLIENT_FILE', 'Client file must be valid JSON.')
      }
      await emit(
        await loginGoogle({
          clientId: requireValue(
            data.installed?.client_id,
            'installed.client_id',
          ),
          clientSecret: requireValue(
            data.installed?.client_secret,
            'installed.client_secret',
          ),
          store,
          onUrl: (url) =>
            process.stderr.write(
              `Open this Google authorization URL in your browser:\n${url}\n`,
            ),
        }),
      )
      return
    }
  }
  if (command === 'import') {
    exact(2)
    await emit(
      await importSearchCsv(requireValue(action, 'CSV path'), {
        site: requireValue(flags.site, '--site'),
        startDate: requireValue(flags['start-date'], '--start-date'),
        endDate: requireValue(flags['end-date'], '--end-date'),
        maxRows:
          flags['max-rows'] === undefined
            ? undefined
            : Number(flags['max-rows']),
      }),
      true,
    )
    return
  }
  if (command === 'issue' && (action === 'ticket' || action === 'edit')) {
    exact(3)
    const issue = await ledgerIssue(
      store,
      requireValue(flags.project, '--project'),
      requireValue(name, 'issue ID'),
    )
    if (action === 'ticket') {
      const ticket = issueTicket(issue)
      if (flags.output) {
        const f = await open(flags.output, 'wx', 0o600)
        try {
          await f.writeFile(ticket)
        } finally {
          await f.close()
        }
      } else process.stdout.write(ticket)
      return
    }
    if (flags.output)
      throw new GwgError(
        'EDIT_OUTPUT',
        'Review the local preview in the terminal without --output.',
      )
    const input = JSON.parse(
      requireValue(flags.params, '--params containing file, from and to'),
    )
    await emit(
      await editContent(
        issue,
        requireValue(input.file, 'file'),
        input.from,
        input.to,
        flags.approve,
      ),
    )
    return
  }
  if (command === 'snapshots') {
    const load = async (id: string | undefined) => {
      if (!id?.startsWith('snapshot-'))
        throw new GwgError(
          'SNAPSHOT_ID',
          'Provide a snapshot ID from snapshots list.',
        )
      const value = await store.read<Report>(id)
      if (value?.schemaVersion !== 1 || !Array.isArray(value.findings))
        throw new GwgError(
          'SNAPSHOT_MISSING',
          'Snapshot was not found or has an unsupported format.',
        )
      return value
    }
    if (action === 'list') {
      exact(2)
      await emit(await store.ids('snapshot-'))
      return
    }
    if (action === 'show') {
      exact(3)
      await emit(await load(name), true)
      return
    }
    if (action === 'gate') {
      exact(4)
      const gate = checkRegression(
        await load(name),
        await load(extra),
        flags.strict,
      )
      await emit(gate)
      process.exitCode = gate.exitCode
      return
    }
    if (action === 'diff') {
      exact(4)
      await emit(compareReports(await load(name), await load(extra)))
      return
    }
  }
  if (command === 'mcp') {
    exact(2)
    if (action === 'config') {
      await emit(mcpConfig())
      return
    }
    if (action === 'serve') {
      await serveMcp(
        {
          network: { allowPrivate: flags['allow-private'] },
          google: { store },
          store,
          allowFiles: flags['allow-files'] === true,
        },
        {
          watchForUpdate: () =>
            watchForUpdate(store, { reader: 'agent', restart: true }),
        },
      )
      return
    }
  }
  if (command === 'skill' && action === 'install') {
    exact(2)
    await emit(
      await installSkill(
        requireValue(flags.to, '--to pointing to a skill parent directory'),
      ),
    )
    return
  }
  if (command === 'telemetry') {
    exact(2)
    if (action === 'status') {
      await emit(await telemetryStatus(store))
      return
    }
    if (action === 'on' || action === 'off') {
      await emit(await setTelemetry(store, action === 'on'))
      return
    }
  }
  if (command === 'update') {
    exact(1)
    const result = await updateInstalled()
    await emit(result)
    if (result.skill.status === 'failed') process.exitCode = 1
    return
  }
  if (command === 'schedule') {
    const project = requireValue(flags.project, '--project')
    await store.project(project)
    if (action === 'run') {
      exact(2)
      const job = flags.job
      if (job !== 'weekly' && job !== 'daily')
        throw new GwgError(
          'ARGUMENT_REQUIRED',
          'Provide --job weekly or daily.',
        )
      const result = await runScheduledJob(
        project,
        job,
        {
          network: { allowPrivate: flags['allow-private'] },
          google: { store },
          store,
        },
        runReport,
      )
      if (result.alerts.length) {
        const lines = result.alerts.map(
          (a) => `${result.ranAt} ${project} ALERT ${a}`,
        )
        await appendFile(
          `${store.root}/alerts-${project}.log`,
          `${lines.join('\n')}\n`,
          { mode: 0o600 },
        )
        process.stderr.write(`${lines.join('\n')}\n`)
      }
      await emit(result)
      return
    }
    exact(1)
    const plan = scheduleFiles({
      project,
      platform: process.platform,
      node: process.execPath,
      cli: await realpath(process.argv[1] ?? 'gwg-seo'),
      home: homedir(),
      storeRoot: store.root,
      weekday: flags.weekday === undefined ? undefined : Number(flags.weekday),
      hour: flags.hour === undefined ? undefined : Number(flags.hour),
    })
    if (flags.install) {
      await emit({ ...plan, ...(await installSchedule(plan)) })
      return
    }
    if (format === 'json')
      await emit({
        ...plan,
        installed: [],
        note: 'Nothing was installed. Re-run with --install to write these jobs.',
      })
    else
      process.stdout.write(
        `${plan.jobs.map((j) => (j.file ? `# ${j.file.path} (${j.when})\n${j.file.content}` : `# ${j.when}\n${j.cronLine}`)).join('\n')}\n# Nothing was installed. Re-run with --install to write these jobs.\n`,
      )
    return
  }
  if (command === 'doctor') {
    exact(1)
    await emit({
      version: await packageVersion(),
      node: process.versions.node,
      nodeSupported:
        Number(process.versions.node.split('.')[0]) > 22 ||
        (Number(process.versions.node.split('.')[0]) === 22 &&
          Number(process.versions.node.split('.')[1]) >= 19),
      storage: store.root,
      reports: listReports().length,
      google: {
        savedOAuth: !!(await store.read('google-auth')),
        environmentToken: !!process.env.GWG_GOOGLE_ACCESS_TOKEN,
        serviceAccountFile: !!process.env.GOOGLE_APPLICATION_CREDENTIALS,
      },
      network: 'Not contacted',
      telemetry: await telemetryStatus(store),
      mcp: mcpConfig(),
    })
    return
  }
  throw new GwgError('COMMAND_UNKNOWN', 'Unknown command. Run gwg-seo --help.')
}
main().catch((error) => {
  process.stderr.write(
    `${encoded({ error: failure(error), ...(newerRelease ? { update: newerRelease } : {}) })}\n`,
  )
  process.exitCode = 1
})
