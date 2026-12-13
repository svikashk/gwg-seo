import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'

const now = new Date('2026-06-01T11:59:59Z')
const reg = (domain = 'shop.test') =>
  runReport(
    'site.registration',
    { domain },
    { now, network: { allowPrivate: true } },
  )
const reply = (body, status = 200) => ({ status, body: JSON.stringify(body) })
const bootstrap = (
  services = [[['test'], ['https://rdap.registry.test/v1/']]],
) => reply({ services })
const record = (events, ldhName = 'shop.test') =>
  reply({
    objectClassName: 'domain',
    ldhName,
    events,
    entities: [{ vcardArray: ['Private registrant'] }],
    links: [{ href: 'https://tracker.test/' }],
  })
const event = (eventDate) => ({ eventAction: 'registration', eventDate })
function mockRdap(t, responses) {
  const calls = []
  t.mock.method(Network.prototype, 'single', async function (url) {
    calls.push(url)
    assert.equal(this.options.allowPrivate, false)
    return responses.shift()
  })
  return calls
}
test('registration validates bare names, endpoints and addresses before the network', async (t) => {
  const calls = mockRdap(t, [])
  for (const input of [
    { domain: 'shop.test', endpoint: 'https://tracker.test/' },
    ...[
      'https://shop.test',
      '127.0.0.1',
      'shop.test:81',
      'localhost',
      'x%40shop.test',
      'x@shop.test',
      'a..test',
      '-shop.test',
      'shop.test/test',
      'shop.test?',
      'shop.test#xx',
      '0x7f000001',
      'bad\tname.test',
    ].map((domain) => ({ domain })),
  ]) {
    await assert.rejects(runReport('site.registration', input), {
      code: 'INVALID_INPUT',
    })
  }
  assert.deepEqual(calls, [])
})
test('registration resolves exact IDN at the longest suffix, reads UTC whole days and excludes personal data', async (t) => {
  const calls = mockRdap(t, [
    bootstrap([
      [['test'], ['https://wrong.test/']],
      [['co.test'], ['http://plain.test/', 'https://registry.test/rdap']],
    ]),
    record(
      [
        event('2026-05-29T14:00:00+02:00'),
        event('2026-05-29T12:00:00Z'),
        { eventAction: 'expiration', eventDate: '2030-01-01T00:00:00Z' },
      ],
      'xn--bcher-kva.co.test',
    ),
  ])
  const out = await reg('BÜCHER.co.test.')
  assert.deepEqual(calls, [
    'https://data.iana.org/rdap/dns.json',
    'https://registry.test/rdap/domain/xn--bcher-kva.co.test',
  ])
  assert.equal(out.data.ageDays, 2)
  assert.equal(out.data.registeredAt, '2026-05-29T12:00:00.000Z')
  assert.equal(out.data.providerCostUsd, 0)
  assert.equal(out.coverage.status, 'complete')
  assert.doesNotMatch(JSON.stringify(out), /tracker|registrant/)
})
test('registration refuses unsupported suffixes, unsafe registries and bootstrap redirects', async (t) => {
  const calls = mockRdap(t, [
    bootstrap(),
    bootstrap([
      [
        ['test'],
        [
          'https://127.0.0.1',
          'https://localhost',
          'https://proxy.test:999',
          'https://user:pass@attacker.test',
          'http://example.com',
          'https://test.test?q=redirect',
        ],
      ],
    ]),
    reply({}, 302),
    { status: 200, body: '<!doctype html>' },
  ])
  for (const domain of ['shop.xtest', 'shop.test', 'shop.test', 'shop.test']) {
    const out = await reg(domain)
    assert.equal(out.coverage.status, 'unavailable')
    assert.equal(out.data.registryUrl, null)
    assert.equal(out.data.ageDays, null)
  }
  assert.equal(calls.length, 4)
})
test('registration reports missing, future, impossible, conflicting, mismatched and inaccessible records as unavailable', async (t) => {
  const records = [
    record([]),
    record([
      { eventAction: 'last changed', eventDate: '2024-10-01T00:00:00Z' },
    ]),
    record([event('2027-01-01T00:00:00Z')]),
    record([event('2024-02-31T12:00:00Z')]),
    record([event('2024-02-01T00:00:00Z'), event('2024-02-02T00:00:00Z')]),
    record([event('2024-01-01T00:00:00Z')], 'other.test'),
    reply({}, 301),
    reply({}, 404),
    reply({}, 429),
    reply({}, 503),
    { status: 200, body: 'invalid personal data' },
  ]
  const calls = mockRdap(
    t,
    records.flatMap((item) => [bootstrap(), item]),
  )
  for (const item of records) {
    const out = await reg()
    assert.equal(out.data.httpStatus, item.status)
    assert.equal(out.data.registeredAt, null)
    assert.equal(out.data.ageDays, null)
    assert.equal(out.coverage.status, 'unavailable')
    assert.doesNotMatch(JSON.stringify(out), /personal data|tracker|registrant/)
  }
  assert.equal(calls.length, records.length * 2)
})

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
)
function ico() {
  const b = Buffer.alloc(22)
  b.writeUInt16LE(1, 2)
  b.writeUInt16LE(1, 4)
  b[6] = b[7] = 1
  b.writeUInt32LE(png.length, 14)
  b.writeUInt32LE(22, 18)
  return Buffer.concat([b, png])
}
function box(type, ...parts) {
  const data = Buffer.concat(parts),
    head = Buffer.alloc(8)
  head.writeUInt32BE(8 + data.length)
  head.write(type, 4)
  return Buffer.concat([head, data])
}
function avif() {
  const hex = (s) => Buffer.from(s, 'hex')
  return Buffer.concat([
    box('ftyp', Buffer.from('avif'), Buffer.alloc(4)),
    box(
      'meta',
      Buffer.alloc(4),
      box('pitm', hex('000000000001')),
      box(
        'iprp',
        box(
          'ipco',
          box('ispe', hex('000000000000000800000008')),
          box('ispe', hex('000000000000010000000100')),
        ),
        box('ipma', hex('00000000000000020002010100010182')),
      ),
    ),
  ])
}
async function fixture(t, html) {
  const hits = []
  const server = createServer((req, res) => {
    hits.push(req.url)
    const respond = (type, body, status = 200) => {
      res.writeHead(status, { 'Content-Type': type })
      res.end(body)
    }
    switch (req.url.split('?')[0]) {
      case '/robots.txt':
        return respond('text/plain', 'User-agent: *\nDisallow: /blocked')
      case '/':
        return respond(
          'text/html',
          `<html><head>${html}</head><body>Test</body></html>`,
        )
      case '/favicon.ico':
        return respond('image/x-icon', ico())
      case '/assets/start':
        res.writeHead(302, { Location: '/assets/icon.png?signature=private' })
        return res.end()
      case '/jump':
        res.writeHead(302, { Location: 'http://127.0.0.1:1/test' })
        return res.end()
      case '/assets/icon.png':
        return respond('image/png', png)
      case '/mask.svg':
        return respond(
          'image/svg+xml',
          '<svg xmlns="http://www.w3.org/2000/svg" width="64px" height="64"/>',
        )
      case '/icon.avif':
        return respond('image/avif', avif())
      case '/html':
        return respond('text/html', '<html><body>Oops</body></html>')
      case '/large':
        return respond('image/jpeg', Buffer.alloc(70000))
      case '/malformed.ico':
        return respond('image/x-icon', ico().subarray(0, 23))
      case '/busy':
        return respond('text/plain', 'Retry later', 429)
      default:
        return respond('text/html', 'missing', 404)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    hits,
    base,
    run: (params = {}) =>
      runReport(
        'page.favicon',
        { url: `${base}/?secret=test`, ...params },
        { network: { allowPrivate: true } },
      ),
  }
}
test('favicon resolves base and redirects, hides query strings, deduplicates requests and checks declared sizes and MIME', async (t) => {
  const { run, base, hits } = await fixture(
    t,
    '<base href="/assets/"><link rel="shortcut ICON" href="start?signature=private" sizes="32x32" type="image/jpeg"><link rel="apple-touch-icon" href="start?signature=private"><link rel="mask-icon" href="/mask.svg" sizes="any"><link rel="icon" href="/icon.avif" sizes="256x256">',
  )
  const out = await run()
  const [first, , svg, primary] = out.data.icons
  assert.equal(out.data.declaredCount, 4)
  assert.equal(out.coverage.status, 'complete')
  assert.equal(first.finalUrl, `${base}/assets/icon.png`)
  assert.deepEqual(first.dimensions, [{ width: 1, height: 1 }])
  assert.equal(first.state, 'observed')
  assert.match(first.issues.join(' '), /Declared sizes/)
  assert.match(first.issues.join(' '), /Declared type/)
  assert.match(first.issues.join(' '), /smaller than 8/)
  assert.equal(hits.filter((h) => h.startsWith('/assets/start')).length, 1)
  assert.deepEqual(svg.dimensions, [{ width: 64, height: 64 }])
  assert.equal(primary.format, 'avif')
  assert.deepEqual(primary.dimensions, [{ width: 256, height: 256 }])
  assert.doesNotMatch(JSON.stringify(out), /secret|signature|private/)
})
test('favicon marks an observed fallback separately and avoids conclusions from error documents', async (t) => {
  const { base, run } = await fixture(t, '')
  const out = await run()
  assert.equal(out.data.declaredCount, 0)
  assert.equal(out.data.icons[0].rel, 'fallback')
  assert.equal(out.data.icons[0].format, 'ico')
  assert.equal(out.data.icons[0].state, 'observed')
  assert.equal(out.findings[0].code, 'favicon-declaration')
  const missing = await run({ url: `${base}/missing` })
  assert.equal(missing.coverage.status, 'unavailable')
  assert.equal(missing.data.icons.length, 0)
})
test('favicon respects robots, declaration limits and cross-origin policy, with bounded reads and partial failures', async (t) => {
  const links = [
    '/html',
    '/missing',
    '/malformed.ico',
    '/busy',
    '/large',
    '/blocked',
    '/jump',
    'http://127.0.0.1:1/external',
    'data:image/png;base64,private',
    'https://u:private@host.test',
    '/overflow',
  ]
  const { hits, run } = await fixture(
    t,
    links.map((href) => `<link rel="icon" href="${href}">`).join(''),
  )
  const out = await run()
  assert.equal(out.data.declaredCount, 11)
  assert.equal(out.coverage.status, 'partial')
  assert.deepEqual(
    out.data.icons.map((i) => i.state),
    [
      'failed',
      'failed',
      'failed',
      'unknown',
      'unknown',
      'unknown',
      'skipped',
      'skipped',
      'skipped',
      'failed',
    ],
  )
  assert.match(out.data.icons[0].issues.join(' '), /HTML/)
  assert.match(out.data.icons[8].issues.join(' '), /Inline data URL skipped/)
  assert.equal(out.data.icons[4].bodyComplete, false)
  assert.equal(out.data.icons[4].bytesRead, 65536)
  assert.equal(hits.includes('/blocked'), false)
  assert.equal(hits.includes('/overflow'), false)
  assert.doesNotMatch(JSON.stringify(out), /private/)
})
test('favicon includes a second origin only when explicitly allowed', async (t) => {
  const other = await fixture(t, '')
  const { run } = await fixture(
    t,
    `<link rel="icon" href="${other.base}/mask.svg">`,
  )
  assert.equal((await run()).data.icons[0].state, 'skipped')
  assert.deepEqual(other.hits, [])
  assert.equal(
    (await run({ includeExternal: true })).data.icons[0].format,
    'svg',
  )
  assert.deepEqual(other.hits, ['/robots.txt', '/mask.svg'])
})
