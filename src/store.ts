import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { encoded, GwgError, type Report, webUrl } from './model.js'
import {
  compareSample,
  crmComparisonScope,
  crmReport,
  targetScope,
} from './sample.js'

export type Project = {
  name: string
  url: string
  searchConsoleSite?: string
  analyticsProperty?: string
  conversionEvent?: string
  conversionLabel?: string
}
type StoredProject = Project & { conversionRevision?: string }
export class LocalStore {
  readonly root: string
  constructor(root = process.env.GWG_SEO_HOME ?? join(homedir(), '.gwg-seo')) {
    this.root = resolve(root)
  }
  private filename(id: string) {
    if (!/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(id))
      throw new GwgError(
        'INVALID_ID',
        'Use an identifier of 1-80 letters, numbers, underscores, or hyphens.',
      )
    return join(this.root, `${id}.json`)
  }
  private async ready() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const stat = await lstat(this.root)
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new GwgError(
        'UNSAFE_STORE',
        'The storage directory must be a real directory, not a symbolic link.',
      )
    await chmod(this.root, 0o700)
  }
  async read<T>(id: string): Promise<T | undefined> {
    const path = this.filename(id)
    await this.ready()
    let file: Awaited<ReturnType<typeof open>>
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new GwgError('STORE_READ', 'Cannot safely read the local record.')
    }
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > 2_000_000)
        throw new GwgError(
          'STORE_LIMIT',
          'Local record is not a regular file under 2 MB.',
        )
      return JSON.parse(await file.readFile('utf8')) as T
    } catch (error) {
      if (error instanceof GwgError) throw error
      throw new GwgError('STORE_FORMAT', 'The local record is not valid JSON.')
    } finally {
      await file.close()
    }
  }
  async write(id: string, value: unknown) {
    const target = this.filename(id),
      text = encoded(value)
    await this.ready()
    const temp = join(this.root, `.${randomUUID()}.tmp`)
    const file = await open(temp, 'wx', 0o600)
    try {
      await file.writeFile(text)
      await file.sync()
      await file.close()
      await rename(temp, target)
    } finally {
      await file.close()
      await rm(temp, { force: true })
    }
    return target
  }
  /**
   * A private directory for one disk-backed crawl: <root>/crawls/<id>/.
   * Neither level may be a symbolic link.
   */
  async crawlDir(id: string, create = true) {
    if (!/^large-[a-f0-9]{12}-\d+-[a-z0-9]+$/.test(id))
      throw new GwgError(
        'INVALID_ID',
        'Provide a large crawl ID such as large-<scope>-<time>-<suffix>.',
      )
    await this.ready()
    const parent = join(this.root, 'crawls'),
      dir = join(parent, id)
    for (const path of [parent, dir]) {
      if (create) await mkdir(path, { recursive: true, mode: 0o700 })
      let stat: Awaited<ReturnType<typeof lstat>>
      try {
        stat = await lstat(path)
      } catch {
        throw new GwgError('SNAPSHOT_MISSING', 'Large crawl was not found.')
      }
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new GwgError(
          'UNSAFE_STORE',
          'The crawl directory must be a real directory, not a symbolic link.',
        )
    }
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!item.isFile() && !(item.isDirectory() && item.name === 'work'))
        throw new GwgError(
          'UNSAFE_STORE',
          'Unexpected link or special file in the saved crawl.',
        )
      if (item.isDirectory()) {
        for (const child of await readdir(join(dir, item.name), {
          withFileTypes: true,
        }))
          if (!child.isDirectory() && !child.isFile())
            throw new GwgError(
              'UNSAFE_STORE',
              'Unexpected link or special file in the crawl working directory.',
            )
      }
    }
    return dir
  }
  /** Large crawl IDs starting with prefix, sorted by name. */
  async crawlIds(prefix: string) {
    await this.ready()
    try {
      return (await readdir(join(this.root, 'crawls')))
        .filter(
          (x) =>
            x.startsWith(prefix) &&
            /^large-[a-f0-9]{12}-\d+-[a-z0-9]+$/.test(x),
        )
        .sort()
    } catch {
      return []
    }
  }
  async remove(id: string) {
    await this.ready()
    await rm(this.filename(id), { force: true })
  }
  async ids(prefix: string) {
    await this.ready()
    return (await readdir(this.root))
      .filter((x) => x.startsWith(prefix) && x.endsWith('.json'))
      .map((x) => x.slice(0, -5))
      .sort()
  }
  async projects() {
    const ids = await this.ids('project-')
    const projects: Project[] = []
    for (const id of ids) {
      const raw = await this.read<StoredProject>(id)
      if (raw) {
        const { conversionRevision: _, ...p } = raw
        projects.push(p)
      }
    }
    return projects
  }
  async putProject(project: Project) {
    const { conversionRevision: _, ...fields } = project as StoredProject
    const p = { ...fields, url: webUrl(project.url) }
    if (p.analyticsProperty && !/^\d+$/.test(p.analyticsProperty))
      throw new GwgError(
        'INVALID_PROPERTY',
        'Analytics property must be a numeric ID.',
      )
    if (
      p.conversionEvent !== undefined &&
      (!p.analyticsProperty ||
        !/^\p{L}[\p{L}\p{N}_]{0,39}$/u.test(p.conversionEvent))
    )
      throw new GwgError(
        'INVALID_INPUT',
        'Choose an exact GA4 event for a specific numeric property ID.',
      )
    if (
      p.conversionLabel !== undefined &&
      (!p.conversionEvent ||
        !p.conversionLabel.trim() ||
        p.conversionLabel.length > 100 ||
        /[@?\p{Cc}\p{Cf}]|:\/\/|www\./iu.test(p.conversionLabel))
    )
      throw new GwgError(
        'INVALID_INPUT',
        'Use a short business label for a selected event. Omit personal data.',
      )
    const previous = await this.read<StoredProject>(`project-${p.name}`)
    if (!previous) {
      const retired = await this.read<{ origin: string }>(`retired-${p.name}`)
      if (
        (retired && retired.origin !== new URL(p.url).origin) ||
        (!retired && (await this.read(`profile-${p.name}`)))
      )
        throw new GwgError(
          'PROJECT_CHANGED',
          'This name has retained project history. Restore the original site or choose a new name.',
        )
    }
    if (previous && new URL(previous.url).origin !== new URL(p.url).origin)
      await this.suspendNotifications(p.name)
    const same =
      previous &&
      previous.analyticsProperty === p.analyticsProperty &&
      previous.conversionEvent === p.conversionEvent &&
      new URL(previous.url).origin === new URL(p.url).origin
    // Commit scope and revision in the same atomic rename. Labels are cosmetic.
    await this.write(`project-${p.name}`, {
      ...p,
      conversionRevision: same ? previous.conversionRevision : randomUUID(),
    })
    return p
  }
  async project(name: string) {
    return (await this.projectState(name)).project
  }
  async projectState(name: string) {
    const p = await this.read<StoredProject>(`project-${name}`)
    if (!p) throw new GwgError('PROJECT_MISSING', 'Project was not found.')
    const { conversionRevision: revision, ...project } = p
    return { project, revision }
  }
  private async suspendNotifications(name: string) {
    const profile = await this.read<Record<string, unknown>>(`profile-${name}`)
    if (profile?.scheduledNotifications)
      await this.write(`profile-${name}`, {
        ...profile,
        scheduledNotifications: false,
      })
  }
  async retireProject(name: string) {
    const current = await this.project(name)
    await this.suspendNotifications(name)
    await this.write(`retired-${name}`, { origin: new URL(current.url).origin })
    await this.remove(`project-${name}`)
  }
  async save(value: Report) {
    const id = `snapshot-${Date.now()}-${randomUUID().slice(0, 8)}`
    await this.write(id, value)
    return id
  }
}
export function compareReports(before: Report, after: Report) {
  if (before.id !== after.id)
    throw new GwgError(
      'REPORT_MISMATCH',
      'Compare snapshots of the same report type.',
    )
  let crmNote = ''
  if (crmReport(before.id)) {
    const first = crmComparisonScope(before),
      last = crmComparisonScope(after)
    if (!first || first.key !== last?.key)
      throw new GwgError(
        'SCOPE_MISMATCH',
        'Save complete CRM cohorts with matching project, hosts, window length, provider, audience, stage, customer fit, attribution and currency.',
      )
    crmNote =
      (first.bound
        ? 'Matched the saved project and origin. '
        : 'Matched landing hosts only. No saved project was verified. ') +
      'CRM account identity is unverified. Review capture coverage and cohort maturity separately. Equal window length does not establish identical contacts or business impact. '
  } else if (targetScope(before) !== targetScope(after))
    throw new GwgError(
      'SCOPE_MISMATCH',
      'Compare the same target, project, property, event and audience.',
    )
  const key = (f: Report['findings'][number]) =>
    JSON.stringify([f.code, f.url, f.observation])
  const old = new Set(before.findings.map(key)),
    next = new Set(after.findings.map(key))
  return {
    before: before.generatedAt,
    after: after.generatedAt,
    sample: compareSample(before, after),
    added: after.findings.filter((f) => !old.has(key(f))),
    absent: before.findings.filter((f) => !next.has(key(f))),
    coverage: { before: before.coverage, after: after.coverage },
    note:
      crmNote +
      'Absent findings are not proof of a fix. Compare acquired pages and coverage before drawing conclusions.',
  }
}
