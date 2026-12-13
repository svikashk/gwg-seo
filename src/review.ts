import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, rename, unlink } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { GwgError, type Report } from './model.js'
import type { Issue } from './reports/outcomes-analysis.js'
import { type AuditData, targetScope } from './sample.js'
import { compareReports, type LocalStore } from './store.js'

/** Compare error identities separately from verbose observations that vary between samples. */
export function checkRegression(before: Report, after: Report, strict = false) {
  const comparison = compareReports(before, after)
  if (!targetScope(before))
    throw new GwgError(
      'SCOPE_MISMATCH',
      'Use two snapshots for the same explicit target.',
    )
  const key = (f: Report['findings'][number]) => JSON.stringify([f.code, f.url])
  // Scored audit findings are grouped at the start URL. Keep the actual
  // affected URLs when the rubric provides them, even if the grade is unchanged.
  const errors = (r: Report) => {
    const checks =
      r.id === 'site.seo-audit' ? (r.data as AuditData).checks : undefined
    const targets = new Map(
      (Array.isArray(checks) ? checks : [])
        .filter((c) => c?.id && Array.isArray(c.affectedUrls))
        .map((c) => ['audit-' + c.id, c.affectedUrls]),
    )
    return r.findings
      .filter((f) => f.severity === 'error')
      .flatMap((f) => {
        const urls = targets.get(f.code)
        return urls?.length
          ? [...new Set(urls)].map((url) => ({ ...f, url }))
          : [f]
      })
  }
  const seen = new Set(errors(before).map(key))
  const newErrors = errors(after).filter((f) => !seen.has(key(f)))
  const uncertain =
    comparison.sample.status === 'changed' ||
    comparison.sample.status === 'unknown' ||
    [before, after].some(
      (r) =>
        !['complete', 'partial'].includes(r.coverage.status) ||
        (strict && r.coverage.status !== 'complete'),
    )
  const state = uncertain
    ? 'inconclusive'
    : newErrors.length
      ? 'regressed'
      : 'no-new-errors-observed'
  return {
    state,
    newErrors,
    coverage: comparison.coverage,
    sample: comparison.sample,
    exitCode: uncertain ? 3 : newErrors.length ? 2 : 0,
    note:
      comparison.sample.reason ??
      'Compared error code and URL. A missing URL or change in sampling can hide a defect. Check both scopes before release.',
  }
}

const plain = (s: string) =>
  s.replace(/\p{Cc}/gu, ' ').replace(/[\\`*_{}[\]()<>#|!~]/g, '\\$&')
export function issueTicket(i: Issue) {
  const target = new URL(i.url)
  target.search = ''
  target.hash = ''
  target.username = ''
  target.password = ''
  const clean = (s: string) =>
    plain(s.replace(/https?:\/\/[^\s]+/gi, (url) => url.split(/[?#]/)[0] ?? ''))
  return [
    `# ${plain(i.code)} on ${plain(target.href)}`,
    '',
    'Project ' +
      plain(i.project) +
      ' / ' +
      plain(i.id) +
      ' / ' +
      plain(i.status),
    '',
    '## Evidence',
    '',
    clean(i.evidence.observation),
    '',
    `Last seen ${plain(i.lastSeen)} via ${plain(i.source)}`,
    '',
    '## Proposed change',
    '',
    clean(i.change),
    '',
    '## Acceptance check',
    '',
    `- [ ] ${clean(i.verification)}`,
    '- [ ] Record the deployed revision and date after verifying the public URL.',
    '- [ ] Compare outcomes at 7, 28, 56 and 90 days using matched periods.',
    '',
  ].join('\n')
}

export async function ledgerIssue(
  store: LocalStore,
  project: string,
  id: string,
) {
  await store.project(project)
  const issue = await store.read<Issue>(`issue-${project}-${id}`)
  if (!issue || issue.id !== id || issue.project !== project)
    throw new GwgError(
      'ISSUE_MISSING',
      'Use issues.list to choose an existing issue for this project.',
    )
  return issue
}

/** Applies one reviewed replacement in a local content file. No shell, network or deployment. */
export async function editContent(
  i: Issue,
  file: string,
  from: string,
  to: string,
  approval?: string,
) {
  const fail = (message: string): never => {
    throw new GwgError('EDIT_REJECTED', message)
  }
  if (i.status !== 'accepted')
    fail('Accept the recommendation before preparing an edit.')
  if (
    !from ||
    typeof from !== 'string' ||
    typeof to !== 'string' ||
    from === to ||
    Math.max(from.length, to.length) > 20000
  )
    fail(
      'Provide distinct from and to strings of at most 20000 characters with a nonempty source.',
    )
  const root = await realpath('.'),
    path = resolve(root, file)
  if (
    !path.startsWith(root + sep) ||
    !/[.](html|md|json|txt)$/i.test(path) ||
    path
      .slice(root.length + 1)
      .split(sep)
      .some((part) => part.startsWith('.') || part === 'node_modules') ||
    (await realpath(path)) !== path
  )
    fail(
      'Use an existing local HTML, Markdown, JSON or text file below the current folder. Avoid hidden folders and symlinks.',
    )
  const read = async () => {
    const f = await open(
      path,
      constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK,
    )
    try {
      const stat = await f.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2000000)
        fail(
          'Choose one regular file no larger than 2 MB with no additional links.',
        )
      const raw = await f.readFile()
      const text = raw.toString('utf8')
      if (text.includes('\0') || !raw.equals(Buffer.from(text)))
        fail('Expected UTF-8 text.')
      return { text, mode: stat.mode & 0o777 }
    } finally {
      await f.close()
    }
  }
  const original = await read()
  const start = original.text.indexOf(from)
  if (start < 0 || original.text.indexOf(from, start + 1) >= 0)
    fail(
      'The source must occur exactly once. Include more surrounding text or refresh the file.',
    )
  const updated =
    original.text.slice(0, start) +
    to +
    original.text.slice(start + from.length)
  if (path.toLowerCase().endsWith('.json'))
    try {
      JSON.parse(updated)
    } catch {
      fail('The proposed edit would invalidate JSON.')
    }
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  const preview = {
    project: i.project,
    id: i.id,
    file: path,
    line: original.text.slice(0, start).split('\n').length,
    from,
    to,
    before: sha(original.text),
    after: sha(updated),
    verification: i.verification,
  }
  const digest = sha(JSON.stringify(preview))
  if (approval === undefined) return { ...preview, digest, applied: false }
  if (approval !== digest)
    fail(
      'The approval does not match this revision, target and edit. Review a fresh preview.',
    )
  const tmp = `${path}.${randomUUID()}.tmp`
  const output = await open(tmp, 'wx', 0o600)
  try {
    try {
      await output.writeFile(updated)
      await output.chmod(original.mode)
      await output.sync()
    } finally {
      await output.close()
    }
    if (
      (await realpath(path)) !== path ||
      (await read()).text !== original.text
    )
      fail('The file changed during review.')
    await rename(tmp, path)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
  if ((await read()).text !== updated)
    fail(
      'The resulting file differs from the approved edit. Inspect the working tree.',
    )
  return { ...preview, digest, applied: true, deployed: false }
}
