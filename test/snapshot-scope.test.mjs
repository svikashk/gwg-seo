import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LocalStore, runReport } from '../dist/index.js'
import { snapshotScopeProblem } from '../dist/reports/snapshot-scope.js'

const url = 'https://shop.example.test/'
const source = `${url}en`
const foreign = 'https://foreign.invalid/secret/'
const owner = { name: 'catalog', url }
const finding = (target = source, code = 'missing-title') => ({
  code,
  url: target,
  severity: 'error',
  observation: 'A title was absent.',
  verify: 'Check the rendered head.',
})
const snapshot = (data = {}, findings = [finding()], id = 'page.audit') => ({
  id,
  data,
  findings,
  schemaVersion: 1,
  generatedAt: '2026-10-31T12:00:00Z',
  coverage: { status: 'complete', reasons: [] },
})

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-snapshot-scope-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  await store.putProject(owner)
  const sync = async (...reports) => {
    const snapshots = await Promise.all(reports.map((s) => store.save(s)))
    return runReport(
      'issues.sync',
      { project: owner.name, sources: [], snapshots },
      {
        env: {},
        store,
        fetch: () => {
          throw Error('No provider reads')
        },
      },
    )
  }
  return { store, sync }
}

test('saved report imports are atomic per snapshot across project, origin and affected addresses', async (t) => {
  const { store, sync } = await setup(t)
  const cases = [
    snapshot({ project: { name: 'foreign-owner', url } }),
    snapshot({ project: { name: owner.name, url: foreign } }),
    snapshot({ start: foreign }),
    snapshot({ url }, [finding(), finding(foreign)]),
    snapshot({ url }, [finding('http://shop.example.test/en')]),
    snapshot({ url }, [finding('https://shop.example.test:444/en')]),
    snapshot({ url }, [finding('https://other:secret@shop.example.test/en')]),
    snapshot({ url }, [finding('//foreign.invalid/secret')]),
    snapshot(
      { url },
      [finding(`${source} | ${foreign}`, 'fix-cannibalization')],
      'reporting.action-list',
    ),
    snapshot(
      { results: [{ url: foreign }] },
      [finding(source, 'not-indexed')],
      'index.inspect',
    ),
  ]
  const r = await sync(...cases)
  assert.deepEqual(r.data.changes.opened, [])
  assert.deepEqual(await store.ids('issue-'), [])
  assert.deepEqual(await store.ids('alerts-'), [])
  assert.notEqual(r.coverage.status, 'complete')
  assert.match(r.coverage.reasons.join(' '), /snapshot/i)
  assert.doesNotMatch(JSON.stringify(r), /foreign|secret|:444/)
})

test('a rejected snapshot leaves valid same-project findings available and prior decisions unchanged', async (t) => {
  const { sync, store } = await setup(t)
  const good = snapshot({ project: { name: owner.name, url }, url: source })
  const bad = snapshot({ url: foreign }, [
    finding(foreign, 'missing-description'),
  ])
  const first = await sync(good, bad)
  assert.equal(first.data.changes.opened.length, 1)
  const [id] = first.data.changes.opened
  await runReport(
    'issues.update',
    {
      project: owner.name,
      id,
      action: 'dismiss',
      reason: 'Intended test variant',
    },
    { store },
  )
  const before = await store.read(`issue-${owner.name}-${id}`)
  const second = await sync(bad, good)
  assert.equal(second.data.changes.opened.length, 0)
  assert.equal((await store.ids('issue-')).length, 1)
  assert.equal(before.status, 'dismissed')
  assert.deepEqual(await store.read(`issue-${owner.name}-${id}`), before)
  assert.doesNotMatch(JSON.stringify(second), /foreign|secret/)
})

test('structured audit targets take precedence over prose and historical fallback addresses stay on origin', async (t) => {
  const { sync, store } = await setup(t)
  const audit = (affectedUrls, observation) =>
    snapshot(
      {
        url,
        pages: [{ url: source, status: 200 }],
        checks: [{ id: 'description', status: 'warn', affectedUrls }],
      },
      [{ ...finding(url, 'audit-description'), observation }],
      'site.seo-audit',
    )
  const rejected = await sync(
    audit([source, foreign], 'Two pages need attention.'),
    audit(undefined, `Missing at ${foreign}`),
  )
  assert.deepEqual(rejected.data.changes.opened, [])
  assert.doesNotMatch(JSON.stringify(rejected), /foreign|secret/)
  const valid = await sync(
    audit([source], 'Reference documentation at https://help.example.test/'),
  )
  assert.equal(valid.data.changes.opened.length, 1)
  const [record] = await store.ids('issue-')
  assert.deepEqual((await store.read(record)).urls, [source])
})

test('malformed saved findings and unassigned non-URL labels cannot enter the project ledger', async (t) => {
  const { sync, store } = await setup(t)
  const result = await sync(
    snapshot({}, [finding('private keyword')], 'keywords.gap'),
    snapshot({}, [null]),
    snapshot({}, [{ ...finding(), verify: null }]),
    snapshot({}, [{ ...finding(), url: '' }]),
    snapshot({}, [{ ...finding(), code: '   ' }]),
    snapshot({}, [{ ...finding(), severity: 'none' }]),
    snapshot({ checks: [null] }, [finding()], 'site.seo-audit'),
    snapshot({ actions: [{}] }, [finding()], 'reporting.action-list'),
  )
  assert.deepEqual(result.data.changes.opened, [])
  assert.deepEqual(await store.ids('issue-'), [])
  assert.doesNotMatch(JSON.stringify(result), /private keyword/)
  const scoped = await sync(
    snapshot(
      { project: owner.name },
      [finding('coffee filters', 'keyword-gap')],
      'keywords.gap',
    ),
  )
  assert.equal(scoped.data.changes.opened.length, 1)
})

test('property checks distinguish GSC domains, exact prefixes, GA4 IDs and individual origins', () => {
  const domain = 'sc-domain:example.test'
  const project = {
    ...owner,
    searchConsoleSite: domain,
    analyticsProperty: '1234',
  }
  const check = (data, target = source, p = project) =>
    snapshotScopeProblem(
      snapshot(data, [finding(target)], 'search.overview'),
      p,
    )
  assert.equal(check({ site: domain }, domain), undefined)
  assert.equal(check({ site: 'sc-domain:EXAMPLE.TEST' }), undefined)
  assert.equal(check({ property: '1234' }), undefined)
  assert.ok(check({ site: domain }, 'https://sibling.example.test/'))
  assert.ok(check({ site: 'sc-domain:other.test' }))
  assert.ok(check({ site: domain }, source, owner))
  assert.ok(
    check({ site: domain }, 'https://badexample.test/', {
      ...project,
      url: 'https://badexample.test/',
    }),
  )
  assert.ok(check({ property: '1235' }))
  assert.ok(check({ project: { name: owner.name, analyticsProperty: '9999' } }))
  const prefix = { ...owner, searchConsoleSite: `${url}shop/` }
  assert.equal(
    check({ site: `${url}shop/` }, `${url}shop/item`, prefix),
    undefined,
  )
  assert.ok(check({ site: url }, `${url}shop/item`, prefix))
  assert.ok(check({ site: `${url}shop/` }, `${url}shopper/item`, prefix))
  assert.ok(check({ site: `${url}shop/` }, `${url}shop/../other`, prefix))
  assert.ok(check({ site: domain }, `${url}shop/item`, prefix))
  assert.equal(
    snapshotScopeProblem(
      snapshot(
        { domain: 'shop.example.test' },
        [finding('dns:shop.example.test')],
        'site.dns',
      ),
      owner,
    ),
    undefined,
  )
})
