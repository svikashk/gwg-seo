import assert from 'node:assert/strict'
import { test } from 'node:test'
import { briefReport, runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'

const site = 'https://store.example/',
  key = 'Example-Key-74822'
const path = `${site}offers/private-verification.txt`
const urls = ['offers/a', 'offers/b'].map((p) => site + p)
function setup(t) {
  const sent = [],
    reads = []
  let body = key
  t.mock.method(Network.prototype, 'get', async (url, _bytes, guard) => {
    reads.push(url)
    if (guard) {
      assert.equal(await guard('https://elsewhere.example/test'), false)
      assert.equal(await guard(`${site}same`), true)
      assert.equal(await guard('http://store.example/key'), false)
    }
    return { body, status: 200 }
  })
  const ctx = {
    env: { INDEXNOW_KEY: key },
    fetch: async (endpoint, init) => {
      sent.push({ endpoint, body: JSON.parse(init.body) })
      return new Response(null, { status: 202 })
    },
  }
  return {
    sent,
    reads,
    set: (v) => {
      body = v
    },
    run: (p) => runReport('site.indexnow', { url: site, urls, ...p }, ctx),
  }
}
test('IndexNow verification and dry runs remove key material from snapshots and findings, including rejected entries', async (t) => {
  const { run, sent, set } = setup(t)
  for (const value of [key, 'bad key']) {
    set(value)
    for (const keyLocation of [undefined, path]) {
      const r = await run({
        keyLocation,
        urls: [
          ...urls,
          path,
          `${site + key}.txt`,
          'https://user:private@bad.example/x',
        ],
      })
      assert.equal(r.data.keyVerified, value === key)
      for (const item of [r, briefReport(r)]) {
        assert.ok(!JSON.stringify(item).includes(key))
        assert.ok(!JSON.stringify(item).includes('user:private'))
        if (keyLocation)
          assert.ok(!JSON.stringify(item).includes('private-verification'))
      }
      assert.equal(r.data.keyLocation, '[hidden]')
      assert.equal(r.data.payloadPreview.key, '[hidden]')
    }
  }
  assert.deepEqual(sent, [])
})
test('IndexNow accepts only matching directory URLs and sends the verified payload only for a matching preview', async (t) => {
  const { run, sent, reads } = setup(t)
  const input = {
    keyLocation: path,
    urls: [
      ...urls,
      `${site}offers-old/x`,
      `${site}help`,
      `${site}offers/../x`,
      `${urls[0]}#top`,
    ],
  }
  const dry = await run(input)
  assert.equal(dry.data.rejectedCount, 3)
  assert.equal(dry.data.urlCount, 2)
  assert.deepEqual(dry.data.payloadPreview.urlList, urls)
  const expectedBatch = dry.data.batchDigest
  for (const changed of [
    [...urls].reverse(),
    [urls[0]],
    [...urls, `${site}offers/new`],
  ]) {
    await assert.rejects(
      run({ ...input, urls: changed, expectedBatch, submit: true }),
      { code: 'INDEXNOW_BATCH_CHANGED' },
    )
  }
  assert.equal(reads.length, 1)
  assert.equal(sent.length, 0)
  const actual = await run({ ...input, expectedBatch, submit: true })
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].body, {
    host: 'store.example',
    key,
    keyLocation: path,
    urlList: urls,
  })
  assert.ok(!JSON.stringify(actual).includes(key))
  assert.equal(actual.data.submission.status, 202)
  assert.match(actual.data.submission.meaning, /pending/)
})
test('IndexNow rejects ambiguous input without network reads and discloses omitted URLs', async (t) => {
  const { run, reads, sent } = setup(t)
  for (const p of [
    { sitemap: `${site}sitemap.xml` },
    { since: '2025-01-02' },
    { keyLocation: 'https://other.example/file' },
    { urls: undefined, since: '2025-02-30' },
  ]) {
    await assert.rejects(run({ ...p, submit: true }))
  }
  assert.equal(sent.length + reads.length, 0)
  const r = await run({ urls: Array.from({ length: 60 }, (_, i) => site + i) })
  assert.equal(r.data.previewOmitted, 10)
  assert.equal(r.data.payloadPreview.urlList.length, 50)
  assert.equal(r.data.urlCount, 60)
  assert.equal(sent.length, 0)
})
