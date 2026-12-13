import { type Report, webUrl } from '../model.js'
import type { Project } from '../store.js'
import { observe } from './outcomes-analysis.js'

type Fields = Record<string, unknown>
const fields = (v: unknown): v is Fields =>
  !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0
const invalid =
  'Snapshot evidence is incomplete or malformed. Save a new full report before importing it.'
const mismatch =
  'Snapshot scope does not match the project, property or exact origin. Select a report for this project.'
const unassigned =
  'Snapshot findings lack a verifiable project or URL. Save a report with an explicit project or site.'

// Only compare structured source and affected addresses. A canonical or
// alternate destination may legitimately point away from the site.
function address(v: unknown) {
  if (!text(v) || !/^https?:\/\/[^/]/i.test(v) || /[\s\\]/u.test(v)) return
  try {
    return new URL(webUrl(v))
  } catch {
    return
  }
}

function property(v: unknown, origin: URL) {
  if (!text(v) || /[?#]/.test(v)) return
  if (!v.startsWith('sc-domain:')) {
    const u = address(v)
    if (u?.origin === origin.origin) return u.href
    return
  }
  const name = v.slice('sc-domain:'.length)
  if (!name || /[:/@\\\s]/.test(name)) return
  const host = address(`https://${name}/`)?.hostname
  if (
    host &&
    (origin.hostname === host || origin.hostname.endsWith(`.${host}`))
  )
    return `sc-domain:${host}`
}

/**
 * Import is atomic per snapshot. Never copy an offending URL, property,
 * finding or project name into the receiving project's coverage messages.
 */
export function snapshotScopeProblem(
  s: Report,
  project: Project,
): string | undefined {
  if (
    s?.schemaVersion !== 1 ||
    !text(s.id) ||
    !/^[a-z][a-z0-9-]*\.[a-z0-9-]+$/.test(s.id) ||
    !['complete', 'partial', 'unavailable'].includes(s.coverage?.status) ||
    !Array.isArray(s.findings) ||
    !fields(s.data)
  )
    return invalid
  const origin = address(project.url)
  if (!origin) return mismatch
  const d = s.data
  const site = property(project.searchConsoleSite, origin)
  let assigned = false
  let prefix: string | undefined
  if (d.project != null) {
    const name = fields(d.project) ? d.project.name : d.project
    if (name !== project.name) return mismatch
    assigned = true
  }
  for (const scope of [d, ...(fields(d.project) ? [d.project] : [])]) {
    for (const value of [scope.site, scope.searchConsoleSite]) {
      if (value == null) continue
      if (!site || property(value, origin) !== site) return mismatch
      if (!site.startsWith('sc-domain:')) prefix = site
      assigned = true
    }
    for (const value of [scope.property, scope.analyticsProperty]) {
      if (value == null) continue
      if (!project.analyticsProperty || value !== project.analyticsProperty)
        return mismatch
      assigned = true
    }
    for (const value of [
      scope.url,
      scope.start,
      scope.origin,
      scope.siteUrl,
      scope.projectUrl,
    ]) {
      if (value == null) continue
      if (address(value)?.origin !== origin.origin) return mismatch
      assigned = true
    }
    for (const value of [scope.domain, scope.host]) {
      if (value == null) continue
      if (
        !text(value) ||
        ![origin.hostname, origin.host].includes(value.toLowerCase())
      )
        return mismatch
      assigned = true
    }
  }
  const local = (v: unknown) => {
    const u = address(v)
    return u?.origin === origin.origin && (!prefix || u.href.startsWith(prefix))
  }
  if (s.id === 'reporting.action-list' && d.actions !== undefined) {
    if (
      !Array.isArray(d.actions) ||
      !d.actions.every(
        (a) =>
          fields(a) &&
          text(a.target) &&
          a.target.split(' | ').every(local) &&
          text(a.type) &&
          text(a.action) &&
          text(a.verify),
      )
    )
      return invalid
  }
  if (s.id === 'site.seo-audit' && d.checks !== undefined) {
    if (!Array.isArray(d.checks)) return invalid
    for (const check of d.checks) {
      if (!fields(check) || !text(check.id)) return invalid
      if (
        check.affectedUrls !== undefined &&
        (!Array.isArray(check.affectedUrls) || !check.affectedUrls.every(local))
      )
        return mismatch
    }
  }
  if (
    s.id === 'site.seo-audit' ||
    s.id === 'site.canonicals' ||
    s.id === 'site.hreflang' ||
    s.id === 'index.inspect'
  ) {
    const rows = s.id === 'index.inspect' ? d.results : d.pages
    if (
      rows !== undefined &&
      (!Array.isArray(rows) ||
        !rows.every((row) => fields(row) && local(row.url)))
    )
      return mismatch
  }
  for (const f of s.findings) {
    if (
      !f ||
      !text(f.code) ||
      !/^[a-z0-9][a-z0-9._-]*$/i.test(f.code) ||
      !['review', 'error'].includes(f.severity) ||
      !text(f.url) ||
      !text(f.observation) ||
      !text(f.verify)
    )
      return invalid
    if (s.id === 'reporting.action-list') {
      if (!f.url.split(' | ').every(local)) return mismatch
      continue
    }
    if (local(f.url)) continue
    if (
      s.id === 'site.seo-audit' ||
      s.id === 'index.inspect' ||
      s.id === 'site.canonicals' ||
      s.id === 'site.hreflang'
    )
      return mismatch
    if (f.url.startsWith('sc-domain:')) {
      if (!site || property(f.url, origin) !== site) return mismatch
      continue
    }
    if (s.id === 'site.dns' && f.url.toLowerCase() === `dns:${origin.hostname}`)
      continue
    if (!assigned) return unassigned
    // Some reports identify a keyword, site aggregate or relative page
    // rather than a URL. Never reinterpret a foreign URL as a text label.
    if (
      /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(f.url) ||
      /[\\\r\n]/.test(f.url) ||
      f.url.includes('://')
    )
      return mismatch
  }
  if (s.id === 'site.seo-audit') {
    // Older audits derive affected URLs during observe(). Check the very
    // values that would be persisted, and prefer the newer structured set.
    const structured = new Set(
      Array.isArray(d.checks)
        ? d.checks
            .filter((c) => c.affectedUrls !== undefined)
            .map((c) => `audit-${c.id}`)
        : [],
    )
    for (const row of observe(s)) {
      if (!structured.has(row.code) && !row.urls.every(local)) return mismatch
    }
  }
}
