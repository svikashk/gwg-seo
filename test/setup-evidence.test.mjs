import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { runReport } from '../dist/index.js'

const site = 'sc-domain:shop.example'
const ctx = (siteEntry) => ({
  env: {},
  google: {
    accessToken: 'fixture',
    fetch: async () => Response.json({ siteEntry }),
  },
})
const check = async (entries) =>
  (await runReport('setup.status', { site }, ctx(entries))).data.checks.find(
    (c) => c.check === 'search-console-property',
  )
test('property presence, permission and truncated results stay distinct', async () => {
  for (const role of ['siteOwner', 'siteFullUser', 'siteRestrictedUser']) {
    const r = await check([{ siteUrl: site, permissionLevel: role }])
    assert.equal(r.status, 'ok')
    assert.ok(r.detail.includes(role))
  }
  const unverified = [{ siteUrl: site, permissionLevel: 'siteUnverifiedUser' }]
  assert.equal((await check(unverified)).status, 'failed')
  assert.equal(
    (await runReport('google.sites', {}, ctx(unverified))).data.unverified,
    1,
  )
  for (const permissionLevel of [undefined, 'undocumented']) {
    assert.equal(
      (await check([{ siteUrl: site, permissionLevel }])).status,
      'warning',
    )
  }
  assert.equal((await check([])).status, 'failed')
  const many = Array.from({ length: 1000 }, (_, i) => ({
    siteUrl: `https://example.com/${i}/`,
    permissionLevel: 'siteOwner',
  }))
  const response = await check([
    ...many,
    { siteUrl: site, permissionLevel: 'siteOwner' },
  ])
  assert.equal(response.status, 'warning')
  assert.match(response.detail, /limit/)
  await assert.rejects(runReport('google.sites', {}, ctx({})), {
    code: 'GOOGLE_RESPONSE',
  })
  await assert.rejects(runReport('google.sites', {}, ctx([null])), {
    code: 'GOOGLE_RESPONSE',
  })
})
test('an absent robots file cannot be reported as reachable and the no-Google option prevents private reads', async (t) => {
  let calls = 0
  const server = createServer((req, res) => {
    if (req.url === '/sitemap.xml')
      return res.end(
        '<urlset><url><loc>https://example.com/</loc></url></urlset>',
      )
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/`
  const r = await runReport(
    'setup.status',
    { url, checkGoogle: false },
    {
      network: { allowPrivate: true },
      env: {},
      google: {
        accessToken: 'fake',
        fetch: async () => {
          calls++
          throw Error()
        },
      },
    },
  )
  const byName = Object.fromEntries(r.data.checks.map((c) => [c.check, c]))
  assert.equal(calls, 0)
  assert.equal(byName.robots.status, 'warning')
  assert.match(byName.robots.detail, /404/)
  assert.equal(byName.sitemap.status, 'ok')
  assert.equal(byName['google-access'].status, 'skipped')
})
