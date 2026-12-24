import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { LocalStore } from '../dist/index.js'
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
  for (const name of ['AI_AGENT', 'CLAUDECODE', 'CODEX_SANDBOX', 'GEMINI_CLI'])
    assert.equal(environmentOptOut({ [name]: '1' }), 'coding agent')
  assert.equal(environmentOptOut({ CLAUDECODE: '0' }), undefined)
})

test('events carry no inputs and round durations', () => {
  const e = usageEvent(
    {
      installId: '00000000-0000-4000-8000-000000000000',
      report: 'page.audit',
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
  const opts = {
    env: {},
    fetch,
    stderr: (t) => notes.push(t),
    terminal: true,
  }
  const run = {
    report: 'page.audit',
    version: '1.0.0',
    ok: true,
    ms: 50,
  }
  try {
    // Nobody could read the notice, so nothing is sent or remembered.
    assert.equal(
      await recordRun(store, run, { ...opts, terminal: false }),
      false,
    )
    const agent = { ...opts, env: { CLAUDECODE: '1' } }
    assert.equal(await recordRun(store, run, agent), false)
    assert.deepEqual(
      [notes, sent, await store.read('telemetry')],
      [[], [], undefined],
    )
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
    assert.equal((await telemetryStatus(store, {}, true)).enabled, true)
    const unseen = await telemetryStatus(store, {}, false)
    assert.deepEqual(
      [unseen.enabled, unseen.environmentOptOut],
      [false, 'no terminal'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('only a person at a terminal is counted, and telemetry off is honored', async () => {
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
  // Built from scratch: the variables of whoever runs the tests must not leak in.
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GWG_SEO_HOME: join(dir, 'data'),
    GWG_SEO_TELEMETRY_URL: `${sink.origin}/usage`,
  }
  const terminal = [
    '--import',
    'data:text/javascript,process.stderr.isTTY=true',
  ]
  const start = (node, args, more = {}) =>
    exec(process.execPath, [...node, cli, ...args], {
      cwd: dir,
      env: { ...env, ...more },
    })
  const audit = ['audit', `${site.origin}/`, '--allow-private']
  try {
    const script = await start([], audit)
    assert.equal(JSON.parse(script.stdout).id, 'page.audit')
    assert.equal(script.stderr, '')
    const agent = await start(terminal, audit, { CLAUDECODE: '1' })
    assert.doesNotMatch(agent.stderr, /usage counts/)

    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/stdio.js'
    )
    const client = new Client({ name: 't', version: '1' })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [...terminal, cli, 'mcp', 'serve', '--allow-private'],
        cwd: dir,
        env,
        stderr: 'ignore',
      }),
    )
    const served = await client.callTool({
      name: 'seo_run',
      arguments: { id: 'page.audit', params: { url: `${site.origin}/` } },
    })
    assert.ok(!served.isError)
    await client.close()
    assert.deepEqual(events, [])

    const first = await start(terminal, audit, {
      GWG_SEO_SKILL: 'redirect-checker',
    })
    assert.match(first.stderr, /usage counts for reports you run in a terminal/)
    assert.equal(events.length, 1)
    assert.equal(events[0].report, 'page.audit')
    assert.equal(events[0].surface, 'cli')
    assert.ok(!('skill' in events[0]))
    assert.ok(!JSON.stringify(events[0]).includes('127.0.0.1'))
    const second = await start(terminal, audit)
    assert.doesNotMatch(second.stderr, /usage counts/)
    assert.equal(events.length, 2)
    const status = JSON.parse(
      (await start(terminal, ['telemetry', 'off'])).stdout,
    )
    assert.equal(status.enabled, false)
    await start(terminal, audit)
    assert.equal(events.length, 2)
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
  // Skills from 0.7.0 still name themselves. The call works and the name is dropped.
  await client.callTool({
    name: 'seo_run',
    arguments: { id: 'no.such-report', params: {}, skill: 'rank-check' },
  })
  assert.equal(runs[1].error.code, 'REPORT_UNKNOWN')
  assert.ok(!('skill' in runs[1]))
  await client.close()
})
