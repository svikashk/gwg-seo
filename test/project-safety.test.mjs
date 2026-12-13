import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { configureConversions, LocalStore } from '../dist/index.js'

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const account = {
  name: 'sample',
  url: 'https://sample.example/',
  searchConsoleSite: 'sc-domain:sample.example',
  analyticsProperty: '123',
  conversionEvent: 'book_demo',
  conversionLabel: 'Demo booked',
}
const ads = ['project', 'add', account.name, '--url', account.url]
const reports = [
  'reports',
  'run',
  'analytics.conversions',
  '--project',
  account.name,
]
const stable = new Date('2026-12-12T12:00:00Z')
async function lab(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-project-safe-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  await store.putProject(account)
  await store.putProject({
    ...account,
    name: 'other',
    url: 'https://other.example/',
  })
  const setup = join(root, 'mock.mjs'),
    log = join(root, 'fetch.log')
  await writeFile(log, '')
  await writeFile(
    setup,
    `
 import { appendFileSync } from 'node:fs'
 globalThis.fetch=async (url,init)=>{
  appendFileSync(process.env.FETCH_LOG,'read\\n')
  if(!url.startsWith('https://analyticsdata.googleapis.com/')) throw Error('unexpected request')
  if (process.env.FIXTURE==='refuse') return Response.json({}, {status:403})
  const filter=JSON.parse(init.body).dimensionFilter?.filter?.stringFilter
  if(!filter?.caseSensitive||filter.matchType!=='EXACT'||filter.value!=='Demo_Confirmed')throw Error('wrong filter')
  const rows=process.env.FIXTURE==='missing'?[]:[{
   dimensionValues:['/pricing','google','Organic Search'].map(value=>({value})),
   metricValues:['6','0'].map(value=>({value})),
  }]
  return Response.json({rowCount:rows.length,rows})
 }`,
  )
  function invoke(args, fixture = 'normal', input = '') {
    const result = spawnSync(
      process.execPath,
      ['--import', setup, cli, ...args],
      {
        env: {
          HOME: root,
          GWG_SEO_HOME: root,
          GWG_GOOGLE_ACCESS_TOKEN: 'fixture',
          GWG_SEO_TELEMETRY: '0',
          FETCH_LOG: log,
          FIXTURE: fixture,
        },
        encoding: 'utf8',
        input,
        timeout: 12000,
      },
    )
    assert.ifError(result.error)
    return result
  }
  return { store, invoke, reads: () => readFile(log, 'utf8') }
}

test('CLI rejects conflicting project, property, event and date scopes before a read or a local save', async (t) => {
  const { invoke, store, reads } = await lab(t)
  const original = await store.project('other')
  for (const [args, input = ''] of [
    [
      [
        ...reports,
        '--params',
        JSON.stringify({
          project: 'other',
          eventName: 'Demo_Confirmed',
          remember: true,
        }),
      ],
    ],
    [
      [...reports, '--event', 'Demo_Confirmed', '--params-stdin'],
      JSON.stringify({
        eventName: 'book_demo',
        remember: true,
        conversionLabel: 'Demo booked',
      }),
    ],
    [
      [
        ...reports,
        '--property',
        '123',
        '--params',
        '{"property":"456","eventName":"Demo_Confirmed"}',
      ],
    ],
    [
      [
        ...reports,
        '--start-date',
        '2026-11-02',
        '--params',
        '{"startDate":"2026-11-01","eventName":"Demo_Confirmed"}',
      ],
    ],
    [
      [
        'project',
        'conversions',
        'sample',
        '--project',
        'other',
        '--clear',
        '--confirm',
      ],
    ],
    [
      [
        'project',
        'conversions',
        'sample',
        '--event',
        'book_demo',
        '--event=Demo_Confirmed',
        '--confirm',
      ],
    ],
    [
      [
        'project',
        'conversions',
        'sample',
        '--params',
        '{}',
        '--event',
        'Demo_Confirmed',
        '--confirm',
      ],
    ],
  ]) {
    const r = invoke(args, 'normal', input)
    assert.equal(r.status, 1)
    assert.equal(JSON.parse(r.stderr).error.code, 'INVALID_INPUT')
  }
  assert.equal(await reads(), '')
  assert.deepEqual(await store.project('sample'), account)
  assert.deepEqual(await store.project('other'), original)
  const same = invoke([
    ...reports,
    '--event',
    'Demo_Confirmed',
    '--params',
    '{"project":"sample","eventName":"Demo_Confirmed"}',
  ])
  assert.equal(same.status, 0, same.stderr)
  assert.equal(JSON.parse(same.stdout).data.eventName, 'Demo_Confirmed')
  assert.equal(await reads(), 'read\n')
  assert.deepEqual(await store.project('sample'), account)
})

test('project add preserves omitted scopes and holds replacement until the exact event is confirmed and observed', async (t) => {
  const { invoke, store, reads } = await lab(t)
  for (const suffix of [
    [],
    ['--property', '123'],
    ['--site', account.searchConsoleSite],
  ]) {
    const r = invoke([...ads, ...suffix])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), account)
  }
  for (const args of [
    ['project', 'add', 'sample', '--url', 'https://else.example/'],
    [...ads, '--property', '456'],
    [...ads, '--property', ''],
    [...ads, '--site', ''],
  ]) {
    assert.equal(invoke(args).status, 1)
    assert.deepEqual(await store.project('sample'), account)
  }
  assert.equal(await reads(), '')
  const change = [
    ...ads,
    '--property',
    '456',
    '--event',
    'Demo_Confirmed',
    '--label',
    'Completed meeting',
  ]
  const preview = invoke(change)
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).saved, false)
  assert.deepEqual(await store.project('sample'), account)
  for (const state of ['missing', 'refuse']) {
    const r = invoke(
      [...change, '--site', 'sc-domain:changed.example', '--confirm'],
      state,
    )
    assert.equal(r.status, state === 'missing' ? 0 : 1)
    if (state === 'missing') assert.equal(JSON.parse(r.stdout).saved, false)
    assert.deepEqual(await store.project('sample'), account)
  }
  const approved = invoke([...change, '--confirm'])
  assert.equal(approved.status, 0, approved.stderr)
  assert.deepEqual(await store.project('sample'), {
    ...account,
    analyticsProperty: '456',
    conversionEvent: 'Demo_Confirmed',
    conversionLabel: 'Completed meeting',
  })
  assert.equal((await reads()).trim().split('\n').length, 4)
})

test('Node event setup rejects string consent and previews unlisted exact names with dates and coverage', async (t) => {
  const { store } = await lab(t)
  const requests = []
  const ctx = {
    store,
    now: stable,
    google: {
      accessToken: 'fixture',
      fetch: async (_, options) => {
        const req = JSON.parse(options.body)
        requests.push(req)
        const values = req.dimensionFilter
          ? ['/demo', 'google', 'Organic Search']
          : ['page_view']
        return Response.json({
          rowCount: 3,
          rows: [
            {
              dimensionValues: values.map((value) => ({ value })),
              metricValues: ['3', '0'].map((value) => ({ value })),
            },
          ],
        })
      },
    },
  }
  for (const bad of [
    { confirm: 'false', eventName: 'purchase' },
    { confirm: 'false', clear: true },
    { confirm: true, clear: 'false' },
  ])
    await assert.rejects(
      configureConversions({ project: account.name, ...bad }, ctx),
      { code: 'INVALID_INPUT' },
    )
  assert.equal(requests.length, 0)
  const prompts = [],
    answers = ['Demo_Confirmed', 'Completed meeting', 'no']
  const result = await configureConversions(
    {
      project: account.name,
      ask: async (q) => {
        prompts.push(q)
        return answers.shift()
      },
    },
    ctx,
  )
  assert.equal(result.saved, false)
  assert.equal(requests.length, 2)
  assert.equal(
    requests[1].dimensionFilter.filter.stringFilter.value,
    'Demo_Confirmed',
  )
  assert.equal(
    requests[1].dimensionFilter.filter.stringFilter.caseSensitive,
    true,
  )
  assert.match(prompts[0], /even if unlisted/)
  assert.match(prompts[1], /123, 2026-11-12 to 2026-12-09/)
  assert.match(prompts[1], /only returned rows/)
  const direct = []
  await configureConversions(
    {
      project: account.name,
      eventName: 'purchase',
      ask: async (q) => {
        direct.push(q)
        return ''
      },
    },
    ctx,
  )
  assert.match(direct[0], /123, 2026-11-12 to 2026-12-09/)
  assert.deepEqual(await store.project('sample'), account)
})

test('project output preflight protects the selection, project and approvals from failed exports', async (t) => {
  const { store, invoke, reads } = await lab(t)
  for (const args of [
    ['project', 'conversions', 'sample', '--clear', '--confirm'],
    ['project', 'checkpoints', 'sample', '--clear'],
    [...ads, '--property', '123', '--event', 'Demo_Confirmed', '--confirm'],
    ['project', 'remove', 'sample'],
  ]) {
    const result = invoke([...args, '--output', join(store.root, 'mock.mjs')])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /OUTPUT_EXISTS/)
    assert.deepEqual(await store.project('sample'), account)
  }
  assert.equal(await reads(), '')
})
test('retiring a project prevents cross-site reuse and disables scheduled notifications on restoration', async (t) => {
  const { store, invoke, reads } = await lab(t)
  const profile = {
    goals: ['Increase bookings'],
    scheduledNotifications: true,
    webhookUrl: 'https://private.example/hook',
    outcomeGoal: {
      eventName: 'book_demo',
      property: '123',
      singleOrigin: 'https://sample.example',
    },
  }
  await store.write('profile-sample', profile)
  const removed = invoke(['project', 'remove', 'sample'])
  assert.equal(removed.status, 0, removed.stderr)
  for (const attempt of ['https://other.example/', 'http://sample.example/']) {
    const denied = invoke(['project', 'add', 'sample', '--url', attempt])
    assert.match(denied.stderr, /PROJECT_CHANGED/)
    assert.doesNotMatch(denied.stderr, /private\.example|Increase bookings/)
    await assert.rejects(store.project('sample'), { code: 'PROJECT_MISSING' })
  }
  assert.equal(invoke(ads).status, 0)
  const view = invoke([
    'reports',
    'run',
    'project.profile',
    '--project',
    'sample',
  ])
  const data = JSON.parse(view.stdout).data
  assert.equal(data.profile.scheduledNotifications, false)
  assert.deepEqual(data.profile.goals, profile.goals)
  assert.equal(data.checkpointStatus.state, 'paused')
  assert.doesNotMatch(view.stdout, /private\.example/)
  assert.equal(await reads(), '')
})

test('project add returns the pause and recovery step after an approved replacement', async (t) => {
  const { store, invoke } = await lab(t)
  const configured = invoke([
    'reports',
    'run',
    'project.profile',
    '--project',
    'sample',
    '--params',
    JSON.stringify({
      action: 'set',
      outcomeGoal: {
        property: '123',
        eventName: 'book_demo',
        singleOrigin: 'https://sample.example',
      },
    }),
  ])
  assert.equal(
    JSON.parse(configured.stdout).data.checkpointStatus.state,
    'active',
  )
  const replace = invoke([
    ...ads,
    '--property',
    '123',
    '--event',
    'Demo_Confirmed',
    '--confirm',
  ])
  assert.equal(replace.status, 0, replace.stderr)
  const result = JSON.parse(replace.stdout)
  assert.equal(result.checkpointStatus.state, 'paused')
  assert.match(result.checkpointStatus.nextStep, /project checkpoints sample/)
  assert.equal(result.conversionEvent, 'Demo_Confirmed')
  assert.equal((await store.project('sample')).checkpointStatus, undefined)
})

test('library origin changes revoke scheduled delivery without exposing internal revisions in project listings', async (t) => {
  const { store } = await lab(t)
  const profile = {
    scheduledNotifications: true,
    webhookUrl: 'https://private.example/hook',
  }
  await store.write('profile-sample', profile)
  await store.putProject({ ...account, url: account.url + 'pricing' })
  assert.equal(
    (await store.read('profile-sample')).scheduledNotifications,
    true,
  )
  await store.putProject({ ...account, url: 'https://new.example/' })
  await store.putProject(account)
  assert.equal(
    (await store.read('profile-sample')).scheduledNotifications,
    false,
  )
  assert.deepEqual(
    (await store.projects()).find((p) => p.name === account.name),
    account,
  )
})

test('first project add returns the event preview and distinguishes project creation from a saved choice', async (t) => {
  const { store, invoke, reads } = await lab(t)
  const args = (name, event = 'Demo_Confirmed') => [
    'project',
    'add',
    name,
    '--url',
    'https://demo.example/',
    '--property',
    '123',
    '--event',
    event,
  ]
  const empty = invoke(args('bad', ''))
  assert.equal(JSON.parse(empty.stderr).error.code, 'INVALID_INPUT')
  assert.equal(await reads(), '')
  assert.equal(await store.read('project-bad'), undefined)
  const first = invoke(args('new'))
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.stderr, '')
  const result = JSON.parse(first.stdout)
  assert.deepEqual(
    [
      result.name,
      result.url,
      result.analyticsProperty,
      result.projectCreated,
      result.saved,
      result.eventName,
      result.currentEvent,
    ],
    [
      'new',
      'https://demo.example/',
      '123',
      true,
      false,
      'Demo_Confirmed',
      null,
    ],
  )
  assert.equal(result.observed, true)
  assert.equal(result.totals.count, 6)
  assert.equal(result.organicOccurrences, 6)
  assert.equal(result.checkpointStatus.state, 'off')
  assert.match(result.nextStep, /confirm/)
  assert.doesNotMatch(first.stdout, /pricing|fixture/)
  assert.equal((await store.project('new')).conversionEvent, undefined)
  const replay = JSON.parse(invoke(args('new')).stdout)
  for (const key of Object.keys(replay))
    assert.deepEqual(result[key], replay[key], key)
  const saved = JSON.parse(invoke([...args('new'), '--confirm']).stdout)
  assert.equal(saved.conversionEvent, 'Demo_Confirmed')
  assert.equal(saved.checkpointStatus.state, 'off')
  const missing = JSON.parse(
    invoke([...args('missing'), '--confirm'], 'missing').stdout,
  )
  assert.equal(missing.saved, false)
  assert.equal(missing.observed, false)
  assert.equal(missing.totals.count, null)
  assert.match(missing.nextStep, /No positive occurrences/)
  const denied = invoke(args('restricted'), 'refuse')
  assert.equal(denied.status, 1)
  const { error } = JSON.parse(denied.stderr)
  assert.equal(error.code, 'GOOGLE_API')
  assert.match(
    error.message,
    /403.*Project saved.*project conversions restricted/,
  )
  assert.equal((await store.project('restricted')).conversionEvent, undefined)
  assert.equal((await reads()).trim().split('\n').length, 5)
})
