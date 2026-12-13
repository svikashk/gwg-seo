import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parse } from 'csv-parse/sync'
import { LocalStore, runReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'
import { Network } from '../dist/network.js'

const account = {
  name: 'private-client-48',
  url: 'https://tenant48.example/private-trial/',
  searchConsoleSite: 'sc-domain:private-scope48.example',
  analyticsProperty: '987654321',
  conversionEvent: 'PrivateBooked48',
  conversionLabel: 'Private Meeting 48',
}
const missing = 'private-missing-48'
const privateValues =
  /private-client-48|private-missing-48|tenant48|private-scope48|987654321|PrivateBooked48|PrivateChanged48|Private Meeting 48|PrivateBad48|private-trial|dummy-value-48|conversionRevision|outcomeRevision/i
const local = { localOnly: true }
const badInputs = [
  { ...local, checkGoogle: true },
  { localOnly: 'true' },
  { localonly: true },
]
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const network = new URL('../dist/network.js', import.meta.url).href

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-local-status-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  const env = {
    HOME: root,
    GWG_SEO_HOME: root,
    GWG_SEO_TELEMETRY: '1',
    GWG_SEO_TELEMETRY_URL: 'https://usage48.example/endpoint',
    GWG_GOOGLE_ACCESS_TOKEN: 'dummy-value-48',
    HUBSPOT_ACCESS_TOKEN: 'dummy-value-48',
    PAGESPEED_API_KEY: 'dummy-value-48',
  }
  const approve = (outcomeGoal) =>
    runReport(
      'project.profile',
      {
        project: account.name,
        action: 'set',
        outcomeGoal,
      },
      { store, env: {} },
    )
  await store.putProject(account)
  await approve({
    property: account.analyticsProperty,
    eventName: account.conversionEvent,
    singleOrigin: new URL(account.url).origin,
  })
  const state = () =>
    Promise.all(
      [
        `project-${account.name}`,
        `profile-${account.name}`,
        `project-${missing}`,
        `profile-${missing}`,
        'telemetry',
      ].map((key) => store.read(key)),
    )
  return { root, store, env, state, approve }
}

function status(data, expected, event = 'selected') {
  assert.equal(data.mode, 'local')
  assert.equal(data.setup.project, 'loaded')
  assert.equal(data.setup.analytics, true)
  assert.equal(data.setup.searchConsole, true)
  assert.equal(data.setup.event, event)
  assert.equal(data.checkpointStatus.state, expected)
  assert.equal(data.credentials.GWG_GOOGLE_ACCESS_TOKEN, true)
  assert.equal(data.credentials.HUBSPOT_ACCESS_TOKEN, true)
  assert.equal(data.credentials.OPENAI_API_KEY, false)
  assert.ok(
    Object.values(data.credentials).every((v) => typeof v === 'boolean'),
  )
}

function brief(report, expected) {
  const at = (ref) => report.evidence.find((e) => e.ref === ref)?.value
  assert.equal(at('/data/checkpointStatus')?.state, expected)
  assert.equal(at('/data/setup')?.event, 'selected')
}

function missingProject(result) {
  if (result.error) assert.equal(result.error.code, 'PROJECT_MISSING')
  else {
    assert.equal(result.data.mode, 'local')
    assert.equal(
      result.data.checks.find((c) => c.check === 'project')?.status,
      'failed',
    )
  }
}

function privateOutput(text, [project, profile]) {
  assert.doesNotMatch(text, privateValues)
  for (const revision of [
    project.conversionRevision,
    profile?.outcomeRevision,
  ]) {
    if (revision)
      assert.ok(!text.includes(revision), 'selection revision leaked')
  }
}

test('CLI local status and project shortcut stay offline and private in JSON, brief, CSV and errors', async (t) => {
  const { root, store, env, state } = await fixture(t)
  const before = await state()
  const log = join(root, 'attempts')
  const preload = join(root, 'deny.mjs')
  await writeFile(log, '')
  // Record attempts before throwing. Both transport and telemetry errors can be swallowed.
  await writeFile(
    preload,
    [
      "import {appendFileSync} from 'node:fs'",
      `import {Network} from ${JSON.stringify(network)}`,
      "const deny=async()=>{appendFileSync(process.env.ATTEMPTS,'network attempted'); throw Error('offline')}",
      'globalThis.fetch=deny',
      'Network.prototype.get=Network.prototype.single=Network.prototype.once=deny',
    ].join('\n'),
  )
  const invoke = (args, expect = 'ok') => {
    const r = spawnSync(process.execPath, ['--import', preload, cli, ...args], {
      cwd: root,
      env: { ...env, ATTEMPTS: log },
      encoding: 'utf8',
      timeout: 15000,
    })
    assert.ifError(r.error)
    privateOutput(r.stdout + r.stderr, before)
    assert.doesNotMatch(r.stderr, /anonymous usage counts/i)
    if (expect === 'ok') assert.equal(r.status, 0, r.stderr)
    if (expect === 'error') assert.notEqual(r.status, 0)
    return r.status === 0 ? r.stdout : r.stderr
  }
  const run = (name, params = local) => [
    'reports',
    'run',
    'setup.status',
    '--project',
    name,
    '--params',
    JSON.stringify(params),
  ]
  const shortcut = ['project', 'status', account.name]
  const report = JSON.parse(invoke(run(account.name)))
  status(report.data, 'active')
  assert.deepEqual(JSON.parse(invoke(shortcut)).data, report.data)
  brief(JSON.parse(invoke([...shortcut, '--view', 'brief'])), 'active')
  const rows = parse(invoke([...run(account.name), '--format', 'csv']), {
    columns: true,
  })
  assert.ok(rows.length > 0)
  for (const row of rows) {
    assert.equal(row.mode, 'local')
    assert.equal(row.weeklyEventState, 'selected')
    assert.equal(row.checkpointState, 'active')
  }
  const noProject = JSON.parse(
    invoke([
      'reports',
      'run',
      'setup.status',
      '--params',
      JSON.stringify(local),
    ]),
  )
  assert.equal(noProject.data.setup.project, 'unset')
  assert.equal(noProject.data.checkpointStatus.state, 'unknown')
  assert.ok(noProject.data.checks.every((c) => c.status === 'skipped'))
  assert.equal(
    JSON.parse(invoke([...shortcut, '--url', account.url], 'error')).error.code,
    'INVALID_INPUT',
  )
  for (const args of [run(missing), ['project', 'status', missing]]) {
    missingProject(JSON.parse(invoke(args, 'missing')))
  }
  for (const params of badInputs) {
    assert.equal(
      JSON.parse(invoke(run(account.name, params), 'error')).error.code,
      'INVALID_INPUT',
    )
  }
  assert.equal(await readFile(log, 'utf8'), '')
  assert.deepEqual(await state(), before)
  assert.deepEqual(await store.ids('snapshot-'), [])
})

test('local MCP setup reports weekly selection and checkpoint consent separately without provider or usage hooks', async (t) => {
  const { store, env, state, approve } = await fixture(t)
  const attempts = []
  const deny = async () => {
    attempts.push('network')
    throw Error('offline')
  }
  for (const method of ['get', 'single', 'once'])
    t.mock.method(Network.prototype, method, deny)
  t.mock.method(globalThis, 'fetch', deny)
  const server = createMcpServer(
    {
      store,
      env,
      google: { accessToken: env.GWG_GOOGLE_ACCESS_TOKEN, fetch: deny },
      fetch: deny,
    },
    { onRun: (e) => attempts.push(e) },
  )
  const client = new Client({ name: 'offline-setup', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  t.after(async () => {
    await client.close()
    await server.close()
  })
  const describe = await client.callTool({
    name: 'seo_describe',
    arguments: { id: 'setup.status' },
  })
  assert.equal(
    JSON.parse(describe.content[0].text).inputSchema.properties.localOnly.type,
    'boolean',
  )
  const call = async (params = local, view = 'full') => {
    const before = await state()
    const res = await client.callTool({
      name: 'seo_run',
      arguments: {
        id: 'setup.status',
        params: { project: account.name, ...params },
        view,
      },
    })
    assert.deepEqual(attempts, [])
    assert.deepEqual(await state(), before)
    privateOutput(JSON.stringify(res), before)
    const result = JSON.parse(res.content[0].text)
    assert.equal(!!res.isError, !!result.error)
    return result
  }
  // A misplaced flag must never fall through to a live check.
  for (const flag of [{ localOnly: true }, { checkGoogle: false }]) {
    const res = await client.callTool({
      name: 'seo_run',
      arguments: {
        id: 'setup.status',
        params: { project: account.name },
        ...flag,
      },
    })
    assert.deepEqual(attempts, [])
    assert.equal(res.isError, true)
    privateOutput(JSON.stringify(res), await state())
  }
  status((await call()).data, 'active')
  status(
    (
      await call({
        ...local,
        checkGoogle: false,
        url: account.url,
        site: account.searchConsoleSite,
      })
    ).data,
    'active',
  )
  missingProject(await call({ ...local, project: missing }))
  for (const params of badInputs)
    assert.equal((await call(params)).error.code, 'INVALID_INPUT')
  await store.putProject({ ...account, conversionEvent: 'PrivateChanged48' })
  const paused = await call()
  status(paused.data, 'paused')
  assert.match(
    JSON.stringify(paused.data),
    /gwg-seo project checkpoints PROJECT/,
  )
  brief(await call(local, 'brief'), 'paused')
  await approve(null)
  status((await call()).data, 'off')
  await store.putProject({
    ...account,
    conversionEvent: undefined,
    conversionLabel: undefined,
  })
  status((await call()).data, 'off', 'unset')
  // Simulate invalid legacy settings without going through putProject's validation.
  await store.write(`project-${account.name}`, {
    ...account,
    conversionEvent: 'PrivateBad48!',
  })
  const invalid = (await call()).data
  status(invalid, 'off', 'invalid')
  assert.match(invalid.checkpointStatus.nextStep, /project conversions PROJECT/)
  assert.deepEqual(await store.ids('snapshot-'), [])
})

test('offline approval distinguishes no profile, damaged approval and a changed project', async (t) => {
  const { store, env, root } = await fixture(t)
  const profileKey = `profile-${account.name}`
  const profile = await store.read(profileKey)
  const read = async (expected, expectedCoverage) => {
    const result = await runReport(
      'setup.status',
      { ...local, project: account.name },
      { store, env },
    )
    assert.doesNotMatch(JSON.stringify(result), privateValues)
    assert.equal(result.coverage.status, expectedCoverage)
    status(result.data, expected)
    assert.ok(
      result.data.checks
        .filter((c) => ['google-access', 'robots', 'sitemap'].includes(c.check))
        .every((c) => c.status === 'skipped'),
    )
  }
  await store.remove(profileKey)
  await read('off', 'complete')
  for (const malformed of [
    null,
    [],
    {},
    { ...profile, project: missing },
    { ...profile, outcomeRevision: 42 },
    {
      ...profile,
      outcomeGoal: { ...profile.outcomeGoal, eventName: 'PrivateBad48!' },
    },
    {
      ...profile,
      outcomeGoal: { ...profile.outcomeGoal, singleOrigin: account.url },
    },
  ]) {
    await store.write(profileKey, malformed)
    await read('unknown', 'partial')
  }
  const path = join(root, `${profileKey}.json`)
  const broken = '{"project":"private-client-48",'
  await writeFile(path, broken)
  await read('unknown', 'partial')
  assert.equal(await readFile(path, 'utf8'), broken)
  await store.write(profileKey, profile)
  await store.putProject({ ...account, conversionEvent: 'PrivateChanged48' })
  await store.putProject(account)
  await read('paused', 'complete')
  await store.write(`project-${account.name}`, { ...account, name: missing })
  const invalid = await runReport(
    'setup.status',
    { ...local, project: account.name },
    { store, env },
  )
  assert.equal(invalid.data.setup.project, 'invalid')
  assert.equal(invalid.data.checkpointStatus.state, 'unknown')
  assert.equal(invalid.coverage.status, 'partial')
  assert.doesNotMatch(JSON.stringify(invalid), privateValues)
})

test('setup without Google still checks public sitemap policy at each hop and omits signed URLs', async (t) => {
  const requests = []
  let path = '/blocked.xml'
  const server = createServer((req, res) => {
    requests.push(req.url)
    if (req.url === '/robots.txt') {
      res.setHeader('content-type', 'text/plain')
      return res.end(
        `User-agent: *\nDisallow: /blocked.xml\nSitemap: ${url}${path}?key=dummy-value-48\n`,
      )
    }
    if (req.url.startsWith('/redirect.xml'))
      return res
        .writeHead(302, { location: '/blocked.xml?key=dummy-value-48' })
        .end()
    if (req.url.startsWith('/missing.xml')) return res.writeHead(404).end()
    res.end(
      '<urlset><url><loc>https://tenant48.example/private-trial/</loc></url></urlset>',
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  t.after(() => server.close())
  for (path of [
    '/blocked.xml',
    '/redirect.xml',
    '/missing.xml',
    '/allowed.xml',
  ]) {
    requests.length = 0
    const result = await runReport(
      'setup.status',
      { url, checkGoogle: false },
      { network: { allowPrivate: true }, env: {} },
    )
    assert.doesNotMatch(JSON.stringify(result), privateValues)
    const sitemap = result.data.checks.find((c) => c.check === 'sitemap')
    assert.equal(sitemap.status, path === '/allowed.xml' ? 'ok' : 'warning')
    if (path === '/blocked.xml' || path === '/redirect.xml')
      assert.match(sitemap.detail, /ROBOTS_DISALLOWED/)
    assert.deepEqual(
      requests,
      path === '/blocked.xml'
        ? ['/robots.txt']
        : ['/robots.txt', `${path}?key=dummy-value-48`],
    )
  }
})
