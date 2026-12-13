import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer } from '../dist/mcp.js'

const url = 'https://www.getwickedgrowth.com/work-with-me/'
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const net = new URL('../dist/network.js', import.meta.url).href

test('interactive CLI shows an occasional implementation link on repeat success, separate from data and silent for automation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gwg-tip-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const preload = join(root, 'mock.mjs')
  const marker = join(root, 'implementation-tip.json')
  await writeFile(
    preload,
    [
      'import { Network } from ' + JSON.stringify(net),
      "for(const key of ['stdin','stdout','stderr']) Object.defineProperty(process[key],'isTTY',{value:process.env.PIPE!==key})",
      "Network.prototype.get=async url=>{const robots=url.endsWith('/robots.txt');const body=robots?'User-agent: *\\nAllow: /':'<html><title>Test</title><h1>Hi</h1></html>';return {url,status:robots?200:Number(process.env.HTTP||200),headers:{'content-type':robots?'text/plain':'text/html'},body,bytes:body.length,redirects:[]}}",
      "globalThis.fetch=async()=>{process.stderr.write('UNEXPECTED_FETCH');throw Error('blocked')}",
    ].join('\n'),
  )
  const run = (
    options = {},
    args = ['audit', 'https://private.example/'],
    expected = 0,
  ) => {
    const r = spawnSync(process.execPath, ['--import', preload, cli, ...args], {
      encoding: 'utf8',
      cwd: root,
      env: {
        HOME: root,
        GWG_SEO_HOME: root,
        GWG_SEO_TELEMETRY: '0',
        ...options,
      },
      timeout: 15000,
    })
    assert.ifError(r.error)
    assert.equal(r.status, expected, r.stderr)
    assert.doesNotMatch(r.stdout, /work-with-me|Get Wicked Growth/)
    assert.doesNotMatch(r.stderr, /UNEXPECTED_FETCH/)
    if (r.stdout) JSON.parse(r.stdout)
    return r.stderr
  }
  assert.equal(run({ GWG_SEO_TIPS: '0' }), '')
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  assert.equal(run(), '')
  assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), {
    checks: 1,
    lastDay: null,
    next: 0,
  })
  for (const options of [
    { PIPE: 'stdout' },
    { PIPE: 'stdin' },
    { PIPE: 'stderr' },
    { CI: '1' },
    { TERM: 'dumb' },
    { GWG_SEO_TIPS: 'off' },
    { HTTP: '503' },
    { HTTP: '404' },
  ])
    assert.equal(run(options), '')
  for (const args of [
    ['audit', 'https://private.example/', '--format', 'json'],
    [
      'reports',
      'run',
      'page.audit',
      '--url',
      'https://private.example/',
      '--view',
      'brief',
    ],
    ['project', 'status', 'missing'],
    ['audit', 'https://private.example/', '--view', 'brief'],
  ])
    assert.equal(run({}, args), '')
  assert.doesNotMatch(run({}, ['audit', 'oops'], 1), /work-with-me/)
  const output = join(root, 'report.html')
  assert.doesNotMatch(
    run({}, [
      'audit',
      'https://private.example/',
      '--format',
      'html',
      '--output',
      output,
    ]),
    /work-with-me/,
  )
  assert.doesNotMatch(await readFile(output, 'utf8'), /work-with-me/)
  const shown = run()
  assert.match(shown, /AI-native system.*Get Wicked Growth/)
  assert.equal(shown.trim().split('\n').at(-1), url)
  assert.doesNotMatch(shown, /private.example/)
  const state = JSON.parse(await readFile(marker, 'utf8'))
  assert.equal(state.checks, 0)
  assert.equal(state.next, 1)
  assert.ok(Number.isInteger(state.lastDay))
  await writeFile(marker, JSON.stringify({ ...state, checks: 7 }))
  assert.equal(run(), '')
  await writeFile(
    marker,
    JSON.stringify({ ...state, checks: 7, lastDay: state.lastDay - 7 }),
  )
  assert.match(
    run({}, [
      'reports',
      'run',
      'page.audit',
      '--url',
      'https://private.example/',
    ]),
    /Running this check every week.*Get Wicked Growth/,
  )
  assert.equal(run(), '')
  await writeFile(marker, 'bad JSON')
  assert.equal(run(), '')
})

test('local MCP manual implementation help is available on demand and never included in report evidence or tool discovery', async (t) => {
  const server = createMcpServer({ env: {} })
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  t.after(async () => {
    await client.close()
    await server.close()
  })
  const uri = 'gwg-seo://help/implementation'
  const entry = (await client.listResources()).resources.find(
    (r) => r.uri === uri,
  )
  assert.match(entry.description, /Optional paid help/)
  const result = await client.readResource({ uri })
  assert.equal(result.contents.length, 1)
  assert.ok(result.contents[0].text.endsWith(url))
  const evidence = await client.callTool({
    name: 'seo_run',
    arguments: { id: 'setup.status', params: { localOnly: true } },
  })
  assert.ok(!evidence.isError)
  assert.doesNotMatch(
    JSON.stringify([
      client.getInstructions(),
      await client.listTools(),
      evidence,
    ]),
    /work-with-me|implementation_help/,
  )
})

import {
  advanceImplementationTip,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'

test('implementation help rotates after both usage and time thresholds and migrates previous markers', () => {
  const day = 86400000
  const start = day * 100
  const step = (state, days = 0) =>
    advanceImplementationTip(state, start + days * day)
  const first = step(undefined)
  assert.equal(first.tip, undefined)
  const second = step(first.state)
  assert.deepEqual(second, step('ready'))
  assert.equal(second.tip.url, url)
  assert.deepEqual(step('shown'), step(second.state))
  let current = second
  for (let i = 0; i < 7; i++) {
    current = step(current.state, 7)
    assert.equal(current.tip, undefined)
  }
  current = step(current.state, 7)
  assert.notEqual(current.tip.message, second.tip.message)
  for (let i = 0; i < 50; i++) {
    current = step(current.state, 13)
    assert.equal(current.tip, undefined)
  }
  assert.match(step(current.state, 14).tip.message, /CRM/)
  assert.throws(() => step({ checks: 8, lastDay: null, next: -1 }))
})

test('Node and local MCP share cadence while opt-outs, brief views and all export formats stay clean', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gwg-node-tips-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  const env = { CI: '', GWG_SEO_TIPS: '1' }
  const now = new Date('2026-01-01T00:00:00Z')
  const context = { store, env, now }
  const tips = []
  const id = 'site.finding-guide'
  const params = { code: 'audit-titles' }
  const run = () => runReport(id, params, context)
  await run()
  await run()
  assert.equal(await store.read('implementation-tip'), undefined)
  context.onImplementationTip = (tip) => tips.push(tip)
  const server = createMcpServer(context)
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  t.after(async () => {
    await client.close()
    await server.close()
  })
  const check = (view = 'full', meta) =>
    client.callTool({
      name: 'seo_run',
      arguments: { id, params, view },
      _meta: meta,
    })
  await check('brief')
  await check('full', { 'getwickedgrowth.com/tips': false })
  env.GWG_SEO_TIPS = '0'
  await run()
  await check()
  env.GWG_SEO_TIPS = '1'
  assert.equal(await store.read('implementation-tip'), undefined)
  await run()
  const response = await check()
  assert.equal(response.content[1].type, 'resource_link')
  assert.equal(response.content[1].uri, url)
  assert.deepEqual(response.content[1].annotations.audience, ['user'])
  assert.equal(JSON.parse(response.content[0].text).id, id)
  assert.doesNotMatch(response.content[0].text, /work-with-me/)
  assert.deepEqual(tips, [])
  now.setUTCDate(8)
  const reports = await Promise.all(Array.from({ length: 8 }, run))
  for (const report of reports)
    for (const format of ['html', 'markdown', 'json', 'csv', 'evidence-csv'])
      assert.doesNotMatch(renderReport(report, format), /work-with-me/)
  assert.equal(tips.length, 1)
  assert.equal(tips[0].url, url)
  assert.notEqual(tips[0].message, response.content[1].title)
  now.setUTCDate(15)
  await Promise.all(Array.from({ length: 7 }, run))
  const repeated = await check()
  assert.match(repeated.content[1].title, /CRM/)
  context.onImplementationTip = () => {
    throw Error('presentation failure')
  }
  now.setUTCDate(22)
  assert.equal((await Promise.all(Array.from({ length: 8 }, run))).length, 8)
  assert.equal((await store.read('implementation-tip')).checks, 0)
})
