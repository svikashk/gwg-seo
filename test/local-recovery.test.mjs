import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalStore, runReport } from '../dist/index.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-local-recovery-'))
  const store = new LocalStore(root)
  const block = t.mock.method(globalThis, 'fetch', async () =>
    assert.fail('Unexpected network request'),
  )
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    assert.equal(block.mock.callCount(), 0)
  })
  const ctx = {
    store,
    env: {},
    fetch: block,
    now: new Date('2026-12-13T12:30:00Z'),
  }
  const manage = (action, list, keywords) =>
    runReport('keywords.lists', { action, list, keywords }, ctx)
  return { root, store, ctx, manage }
}

test('saved list inventory preserves valid records and withholds broken records without leaking their values', async (t) => {
  const { root, store, manage } = await fixture(t)
  const empty = await manage('list')
  assert.equal(empty.coverage.status, 'complete')
  assert.equal(empty.data.unreadable, 0)
  await store.write('keywords-shadow', {
    name: 'wrong',
    keywords: ['private-sample'],
  })
  await writeFile(
    join(root, 'keywords-broken.json'),
    '{"token":"private-sample"',
  )
  const unavailable = await manage('list')
  assert.equal(unavailable.coverage.status, 'unavailable')
  assert.equal(unavailable.data.unreadable, 2)
  assert.deepEqual(unavailable.data.lists, [])
  await store.write('keywords-current', {
    name: 'current',
    keywords: ['private-sample'],
    updatedAt: '2026-12-11',
  })
  await store.write('keywords-legacy', { keywords: [] })
  const partial = await manage('list')
  assert.equal(partial.coverage.status, 'partial')
  assert.equal(partial.data.unreadable, 2)
  assert.deepEqual(
    partial.data.lists.map((r) => [r.name, r.keywords, r.updatedAt]),
    [
      ['current', 1, '2026-12-11'],
      ['legacy', 0, undefined],
    ],
  )
  assert.doesNotMatch(
    JSON.stringify([unavailable, partial]),
    /private-sample|shadow|broken|wrong|token/,
  )
  assert.deepEqual((await manage('show', 'legacy')).data.list, {
    name: 'legacy',
    keywords: [],
  })
  assert.equal((await manage('add', 'legacy', ['CRM', 'crm'])).data.changed, 1)
  assert.equal(
    (await manage('show', 'current')).data.list.updatedAt,
    '2026-12-11',
  )
  await assert.rejects(manage('remove', 'absent', ['one']), {
    code: 'LIST_MISSING',
  })
  assert.equal(await store.read('keywords-absent'), undefined)
})

test('damaged keyword lists block mutation and ranking before a provider request, then recover from a valid copy', async (t) => {
  const { root, ctx, manage } = await fixture(t)
  const path = join(root, 'keywords-core.json')
  for (const record of [
    null,
    {},
    { keywords: null },
    { keywords: 'private-sample' },
    { keywords: ['one', 1] },
    { keywords: ['one', '  '] },
    { keywords: ['one', 'ONE'] },
    { keywords: ['x'.repeat(201)] },
    { keywords: Array(1001).fill('one') },
    { name: 'other', keywords: ['one'] },
    { updatedAt: 'private-sample', keywords: ['one'] },
    { keywords: ['one'], secret: 'private-sample' },
    undefined,
  ]) {
    const raw = JSON.stringify(record) ?? '{"private-sample"'
    await writeFile(path, raw)
    const verify = (error) => {
      assert.equal(
        error.code,
        record === undefined ? 'STORE_FORMAT' : 'LIST_INVALID',
      )
      assert.match(error.message, /restore a verified copy/)
      assert.doesNotMatch(error.message, /private-sample|secret|keywords-core/)
      return true
    }
    for (const action of ['show', 'add', 'remove', 'delete']) {
      await assert.rejects(manage(action, 'core', ['new']), verify)
      assert.equal(await readFile(path, 'utf8'), raw)
    }
    await assert.rejects(
      runReport(
        'keywords.live-rank',
        { list: 'core', domain: 'shop.example', allowPaid: true },
        ctx,
      ),
      verify,
    )
  }
  await writeFile(path, JSON.stringify({ keywords: ['first'] }))
  assert.deepEqual(
    (await manage('add', 'core', ['second'])).data.list.keywords,
    ['first', 'second'],
  )
  assert.equal((await manage('list')).coverage.status, 'complete')
})

test('issue updates reject unknown IDs and invalid transitions without changing the ledger, then recover after reopening', async (t) => {
  const { store, ctx } = await fixture(t)
  const project = 'shop',
    id = '012345abcdef'
  const update = (action, params = {}) =>
    runReport('issues.update', { project, id, action, ...params }, ctx)
  await store.putProject({ name: project, url: 'https://shop.example/' })
  await assert.rejects(update('accept'), {
    code: 'ISSUE_MISSING',
    message: /issues.list/,
  })
  const key = `issue-shop-${id}`
  const original = {
    project,
    id,
    urls: ['https://shop.example/'],
    history: [],
    status: 'open',
    checkpoints: [],
  }
  await store.write(key, original)
  await assert.rejects(update('dismiss'), {
    code: 'INVALID_INPUT',
    message: /reason/,
  })
  await assert.rejects(update('ship', { date: '2026-12-14' }), {
    code: 'INVALID_DATE',
  })
  assert.deepEqual(await store.read(key), original)
  const dismissed = await update('dismiss', {
    reason: 'Waiting for product review',
  })
  await assert.rejects(update('ship'), {
    code: 'INVALID_INPUT',
    message: /Reopen/,
  })
  assert.deepEqual(await store.read(key), dismissed.data.issue)
  await update('reopen')
  const shipment = await update('ship')
  assert.equal(shipment.data.issue.status, 'shipped')
  assert.deepEqual(
    shipment.data.checkpoints.map((c) => c.day),
    [7, 28, 56, 90],
  )
})
test('finding guide rejects unknown codes and recovers through local discovery with a verifiable observation', async (t) => {
  const { ctx } = await fixture(t)
  const guide = (code) => runReport('site.finding-guide', { code }, ctx)
  await assert.rejects(guide('unknown-private-sample'), {
    code: 'ISSUE_UNKNOWN',
    message: /without a code/,
  })
  const all = await guide()
  const target = all.data.issues.find((r) => r.code === 'community-query-weak')
  assert.ok(target)
  assert.deepEqual((await guide(target.code)).data.issues, [target])
})
