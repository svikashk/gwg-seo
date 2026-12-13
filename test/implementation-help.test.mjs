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

test('interactive CLI shows one implementation link on repeat success, separate from data and silent for automation', async (t) => {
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
  assert.equal(JSON.parse(await readFile(marker, 'utf8')), 'ready')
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
    ['reports', 'run', 'page.audit', '--url', 'https://private.example/'],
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
  assert.equal(JSON.parse(await readFile(marker, 'utf8')), 'shown')
  assert.equal(run(), '')
  await writeFile(marker, 'bad JSON')
  assert.equal(run(), '')
})

test('local MCP implementation help is opt-in and never included in report evidence or tool discovery', async (t) => {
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
