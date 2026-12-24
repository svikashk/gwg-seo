import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { LocalStore } from '../dist/index.js'
import { skillNames } from '../dist/skill-names.js'
import {
  environmentOptOut,
  recordRun,
  roundDuration,
  telemetryStatus,
  usageEvent,
} from '../dist/telemetry.js'

const exec = promisify(execFile)
const cli = new URL('../dist/cli.js', import.meta.url).pathname

async function listen(handler) {
  const server = createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, origin: `http://127.0.0.1:${server.address().port}` }
}

test('environment opt-outs', () => {
  assert.equal(environmentOptOut({}), undefined)
  assert.equal(
    environmentOptOut({ GWG_SEO_TELEMETRY: '0' }),
    'GWG_SEO_TELEMETRY',
  )
  assert.equal(
    environmentOptOut({ GWG_SEO_TELEMETRY: 'off' }),
    'GWG_SEO_TELEMETRY',
  )
  assert.equal(environmentOptOut({ DO_NOT_TRACK: '1' }), 'DO_NOT_TRACK')
  assert.equal(environmentOptOut({ DO_NOT_TRACK: '0' }), undefined)
  assert.equal(environmentOptOut({ CI: 'true' }), 'CI')
  assert.equal(environmentOptOut({ NODE_TEST_CONTEXT: 'child' }), 'test runner')
})

test('events carry no inputs and round durations', () => {
  const e = usageEvent(
    {
      installId: '00000000-0000-4000-8000-000000000000',
      report: 'page.audit',
      surface: 'cli',
      version: '9.9.9',
      ok: false,
      error: { code: 'FETCH_FAILED', message: 'https://secret.example/path' },
      ms: 1234,
    },
    new Set(['page.audit']),
  )
  assert.deepEqual(Object.keys(e).sort(), [
    'arch',
    'error',
    'install',
    'ms',
    'node',
    'os',
    'outcome',
    'report',
    'schema',
    'surface',
    'version',
  ])
  assert.equal(e.error, 'FETCH_FAILED')
  assert.equal(e.ms, 2500)
  assert.ok(!JSON.stringify(e).includes('secret.example'))
  const odd = usageEvent(
    {
      installId: 'x',
      report: 'https://x.test',
      surface: 'mcp',
      version: '1',
      ok: false,
      error: new Error('boom'),
      ms: 1,
    },
    new Set(),
  )
  assert.equal(odd.report, 'unknown')
  assert.equal(odd.error, 'OTHER')
  assert.equal(roundDuration(-5), 0)
  assert.equal(roundDuration(999999), 120000)
})

test('recordRun: notice once, opt-out respected, failures swallowed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-tel-'))
  const store = new LocalStore(join(dir, 'data'))
  const sent = []
  const fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body))
    return new Response('{}', { status: 202 })
  }
  const notes = []
  const opts = { env: {}, fetch, stderr: (t) => notes.push(t) }
  const run = {
    report: 'page.audit',
    surface: 'cli',
    version: '1.0.0',
    ok: true,
    ms: 50,
  }
  try {
    assert.equal(await recordRun(store, run, opts), true)
    assert.equal(await recordRun(store, run, opts), true)
    assert.equal(notes.length, 1)
    assert.equal(sent.length, 2)
    assert.equal(sent[0].install, sent[1].install)
    assert.equal(
      await recordRun(store, run, { ...opts, env: { DO_NOT_TRACK: '1' } }),
      false,
    )
    assert.equal(sent.length, 2)
    const broken = async () => {
      throw new Error('offline')
    }
    assert.equal(await recordRun(store, run, { ...opts, fetch: broken }), false)
    assert.equal((await telemetryStatus(store, {})).enabled, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('CLI sends one event per run and honors telemetry off', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-tel-cli-'))
  const events = []
  const sink = await listen((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c
    })
    req.on('end', () => {
      events.push(JSON.parse(body))
      res.writeHead(202).end()
    })
  })
  const site = await listen((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('User-agent: *\nAllow: /')
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(
      '<!doctype html><html lang="en"><head><title>Fixture page</title></head><body><h1>Hi</h1></body></html>',
    )
  })
  const env = {
    ...process.env,
    GWG_SEO_HOME: join(dir, 'data'),
    GWG_SEO_TELEMETRY_URL: `${sink.origin}/usage`,
  }
  for (const k of [
    'NODE_TEST_CONTEXT',
    'CI',
    'DO_NOT_TRACK',
    'GWG_SEO_TELEMETRY',
  ])
    delete env[k]
  const run = (args) =>
    exec(process.execPath, [cli, ...args], { cwd: dir, env })
  try {
    const first = await run(['audit', `${site.origin}/`, '--allow-private'])
    assert.match(first.stderr, /anonymous usage counts/)
    assert.equal(events.length, 1)
    assert.equal(events[0].report, 'page.audit')
    assert.equal(events[0].surface, 'cli')
    assert.ok(!JSON.stringify(events[0]).includes('127.0.0.1'))
    const second = await run(['audit', `${site.origin}/`, '--allow-private'])
    assert.doesNotMatch(second.stderr, /anonymous usage counts/)
    assert.equal(events.length, 2)
    assert.ok(!('skill' in events[1]))
    await exec(
      process.execPath,
      [cli, 'audit', `${site.origin}/`, '--allow-private'],
      { cwd: dir, env: { ...env, GWG_SEO_SKILL: 'redirect-checker' } },
    )
    assert.equal(events[2].skill, 'redirect-checker')
    const status = JSON.parse((await run(['telemetry', 'off'])).stdout)
    assert.equal(status.enabled, false)
    await run(['audit', `${site.origin}/`, '--allow-private'])
    assert.equal(events.length, 3)
  } finally {
    sink.server.close()
    site.server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP server reports each seo_run through onRun', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import(
    '@modelcontextprotocol/sdk/inMemory.js'
  )
  const { createMcpServer } = await import('../dist/mcp.js')
  const runs = []
  const server = createMcpServer({}, { onRun: (r) => runs.push(r) })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 't', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  const out = await client.callTool({
    name: 'seo_run',
    arguments: { id: 'no.such-report', params: {} },
  })
  assert.equal(out.isError, true)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].ok, false)
  assert.equal(runs[0].error.code, 'REPORT_UNKNOWN')
  assert.ok(!('skill' in runs[0]))
  await client.callTool({
    name: 'seo_run',
    arguments: { id: 'no.such-report', params: {}, skill: 'rank-check' },
  })
  assert.equal(runs[1].skill, 'rank-check')
  await client.close()
})

test('only published skill names are sent', () => {
  const folders = readdirSync(new URL('../skills/', import.meta.url))
  // Copies of the main skill installed before its rename still send gwg-seo.
  assert.deepEqual(
    [...skillNames].toSorted(),
    [...folders, 'gwg-seo'].toSorted(),
  )
  const base = {
    installId: 'x',
    report: 'page.audit',
    surface: 'cli',
    version: '1.0.0',
    ok: true,
    ms: 1,
  }
  assert.equal(usageEvent({ ...base, skill: 'rank-check' }).skill, 'rank-check')
  const secret = usageEvent({ ...base, skill: 'acme-client-audit' })
  assert.equal(secret.skill, 'other')
  assert.ok(!JSON.stringify(secret).includes('acme'))
  assert.ok(!('skill' in usageEvent({ ...base, skill: '' })))
})
