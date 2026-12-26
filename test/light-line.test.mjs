import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { lightLine } from '../dist/light-line.js'

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const joke = 'Enjoy it. Someone’s about to rename a page.'
const result = (counts = {}, status = 'complete', id = 'site.link-check') => {
  const all = {
    ok: 0,
    broken: 0,
    error: 0,
    blocked: 0,
    unverified: 0,
    ...counts,
  }
  return {
    id,
    coverage: { status, reasons: [], notes: [] },
    data: { counts: all, verified: all.ok + all.broken + all.error },
  }
}

test('only a clean link check earns the line, and gaps are named', () => {
  assert.equal(
    lightLine(result({ ok: 12 }), {}, true),
    `No broken links. ${joke}`,
  )
  assert.equal(
    lightLine(result({ ok: 12, blocked: 3 }, 'partial'), {}, true),
    `No broken links in the 12 checked. ${joke}`,
  )
  for (const report of [
    result({ ok: 12, broken: 1 }),
    result({ ok: 12, error: 1 }),
    result({ blocked: 4 }, 'partial'),
    result({}, 'unavailable'),
    result({ ok: 12 }, 'complete', 'site.redirects'),
  ])
    assert.equal(lightLine(report, {}, true), undefined)
})

test('agents, CI, pipes and people who turned tips off never get it', () => {
  const clean = result({ ok: 12 })
  assert.equal(lightLine(clean, {}, false), undefined)
  for (const env of [
    { CLAUDECODE: '1' },
    { CODEX_THREAD_ID: 'x' },
    { AI_AGENT: 'x' },
    { CI: 'true' },
    { GWG_SEO_TIPS: '0' },
  ])
    assert.equal(lightLine(clean, env, true), undefined)
})

test('the command says it on stderr, below a report that stays plain JSON', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-light-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const server = createServer((req, res) => {
    const found = ['/', '/about', '/robots.txt', '/gone-link'].includes(req.url)
    const robots = req.url === '/robots.txt'
    res.writeHead(found ? 200 : 404, {
      'content-type': robots ? 'text/plain' : 'text/html',
    })
    res.end(
      robots
        ? 'User-agent: *\nAllow: /'
        : `<!doctype html><html lang="en"><title>Page</title><a href="${req.url === '/gone-link' ? '/missing' : '/about'}">Next</a></html>`,
    )
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const site = `http://127.0.0.1:${server.address().port}`
  const run = (path, { person = true, env = {}, more = [] } = {}) =>
    new Promise((done) => {
      const child = spawn(
        process.execPath,
        [
          ...(person
            ? ['--import', 'data:text/javascript,process.stderr.isTTY=true']
            : []),
          cli,
          'reports',
          'run',
          'site.link-check',
          '--url',
          `${site}${path}`,
          '--allow-private',
          ...more,
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            GWG_SEO_HOME: join(dir, 'data'),
            GWG_SEO_TELEMETRY: '0',
            GWG_SEO_UPDATE_CHECK: '0',
            ...env,
          },
        },
      )
      const out = { stdout: '', stderr: '' }
      for (const name of ['stdout', 'stderr'])
        child[name].setEncoding('utf8').on('data', (text) => {
          out[name] += text
        })
      child.once('close', () => done(out))
    })
  const file = join(dir, 'report.json')
  const [person, saved, agent, piped, quiet, broken] = await Promise.all([
    run('/'),
    run('/', { more: ['--output', file] }),
    run('/', { env: { CLAUDECODE: '1' } }),
    run('/', { person: false }),
    run('/', { env: { GWG_SEO_TIPS: '0' } }),
    run('/gone-link'),
  ])
  assert.match(
    person.stderr,
    /^No broken links( in the \d+ checked)?\. Enjoy it\./,
  )
  assert.ok(person.stderr.endsWith(`${joke}\n`))
  assert.equal(JSON.parse(person.stdout).data.counts.broken, 0)
  assert.doesNotMatch(person.stdout, /rename a page/)
  assert.ok(saved.stderr.endsWith(`${joke}\n`))
  assert.doesNotMatch(await readFile(file, 'utf8'), /rename a page/)
  for (const other of [agent, piped, quiet]) {
    assert.equal(other.stderr, '')
    assert.equal(other.stdout.length > 0, true)
    assert.doesNotMatch(other.stdout, /rename a page/)
  }
  assert.equal(JSON.parse(broken.stdout).data.counts.broken, 1)
  assert.equal(broken.stderr, '')
})
