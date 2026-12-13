import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'

const range = (from, n) => Array.from({ length: n }, (_, i) => i + from)
export const item = (n) => (n === 0 ? '/' : `/products/${n}`)
export const inventory = range(0, 300).map(item)
export const offers = range(1, 10).map(item)
export const oldLinks = range(1, 5).map((n) => `/legacy/${n}`)
export const files = range(1, 30).map((n) => `/reviews/${n}`)
export const botPaths = [item(31), item(32), item(33)]
export const expected = {
  'canonical-loop': [11, 12].map(item),
  'indexing-directive': range(13, 5).map(item),
  'hreflang-no-return': range(18, 3).map(item),
  'redirect-chain': ['/legacy/1', '/legacy/2'],
  'orphan-page': [297, 298, 299].map(item),
  'js-only-links': [2, 6].map(item),
  'schema-invalid-json': [24, 25, 26].map(item),
  'schema-price-mismatch': [1, 5, 9].map(item),
  'content-stale': [27, 28, 29].map(item),
  'ai-crawler-blocked': [31, 32].map(item),
  'llms-dead-link': ['/gone', '/retired'],
  'duplicate-title': [34, 35, 36, 37].map(item),
  'thin-page': range(38, 6).map(item),
}
assert.equal(Object.values(expected).flat().length, 40)
export const mismatches = {
  'offers.price': [1, 5, 9, 11],
  'aggregateRating.ratingValue': [13, 17, 19],
  'author.name': [21, 25, 29],
}
const script = (data) =>
  `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', ...data })}</script>`
function listing(n) {
  const name = `Workshop kit ${n}`
  const schema = {
    '@type': 'Product',
    name,
    offers: { '@type': 'Offer', price: 49, priceCurrency: 'USD' },
  }
  return `${script(schema)}<h2>${name}</h2><p>Price $${[1, 5, 9, 11].includes(n) ? 39 : 49}.00</p>`
}
// Three kinds of visible claims with independent controls. Item 11 has
// a non-price number that happens to match the incorrect offer price.
function review(n) {
  if (n <= 12)
    return listing(n) + (n === 11 ? '<p>Box includes 49 pieces.</p>' : '')
  if (n <= 20) {
    const name = 'Repair demonstrations'
    return `${script({ '@type': 'Product', name, aggregateRating: { '@type': 'AggregateRating', ratingValue: 4.8, reviewCount: 82 } })}<h1>${name}</h1><p>Rating ${[13, 17, 19].includes(n) ? '3.7' : '4.8'} based on 82 reviews.</p>`
  }
  const headline = 'Choosing a repair kit'
  return `${script({ '@type': 'Article', headline, author: { '@type': 'Person', name: 'Ira Jones' } })}<h1>${headline}</h1><p>By ${[21, 25, 29].includes(n) ? 'Sam Chen' : 'Ira Jones'}</p>`
}

const doc = (head, body) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`
const links = (paths) =>
  paths.map((path) => `<a href="${path}">Record ${path}</a>`).join(' ')
function detail(n, origin) {
  const title = [34, 35].includes(n)
    ? 'Storage options'
    : [36, 37].includes(n)
      ? 'Bearing guide'
      : `Workshop record ${n}`
  let head = `<title>${title}</title><meta name="description" content="Workshop notes for item ${n}."><link rel="canonical" href="${origin}${item(n === 11 ? 12 : n === 12 ? 11 : n)}">`
  const directives = new Map([
    [13, 'noindex'],
    [14, 'none'],
    [15, 'noindex, nofollow'],
    [44, 'max-image-preview:none'],
    [45, 'max-image-preview: none, follow'],
  ])
  if (directives.has(n))
    head += `<meta name="robots" content="${directives.get(n)}">`
  if (n >= 18 && n <= 23) {
    const en = n <= 20 ? n : n - 3
    const alternate = (lang, k) =>
      `<link rel="alternate" hreflang="${lang}" href="${origin}${item(k)}">`
    head += alternate('fr', en + 3) + alternate('x-default', en + 3)
    if (n <= 20) head += alternate('en', en)
  }
  if (n >= 24 && n <= 26)
    head += '<script type="application/ld+json">{"@type":"Product",}</script>'
  if (n >= 27 && n <= 30)
    head += script({
      '@type': 'Article',
      headline: title,
      dateModified: n === 30 ? '2026-12-01' : '2022-01-10',
    })
  let body = `<h1>${title}</h1>`
  if (n === 0) body += links(inventory.slice(1, 297))
  else body += '<a href="/">View catalog</a>'
  if (n > 0 && n <= 10) body += listing(n)
  if (n === 2 || n === 6)
    body += `<script>document.body.insertAdjacentHTML('beforeend',${JSON.stringify(links(inventory.slice(71, 78)))})</script>`
  if (n < 38 || n > 43)
    body += range(0, 11)
      .map(
        (i) =>
          `<p>Workshop ${n} inspected sample ${n * 1000 + i} under test condition ${n * 100 + i} on bench ${n}.</p>`,
      )
      .join('')
  return doc(head, body)
}
function respond(req, res, origin) {
  const path = req.url
  const send = (type, body) => {
    res.setHeader('Content-Type', type)
    res.end(body)
  }
  if (path === '/robots.txt')
    return send(
      'text/plain',
      `User-agent: *\nAllow: /\n\nUser-agent: OAI-SearchBot\nDisallow: /products/31$\nDisallow: /products/32$\n\nSitemap: ${origin}/sitemap.xml\n`,
    )
  if (path === '/sitemap.xml')
    return send(
      'application/xml',
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${inventory.map((p) => `<url><loc>${origin}${p}</loc></url>`).join('')}</urlset>`,
    )
  if (path === '/llms.txt')
    return send(
      'text/plain',
      `# Workshop\n\n> Catalog\n\n## Products\n\n- [Record](${origin}/products/1)\n- [Old](${origin}/gone)\n- [Former](${origin}/retired)\n`,
    )
  const redirect = path.match(/^\/legacy\/([1-5])(?:\/([ab]))?$/)
  if (redirect) {
    const [, id, stage] = redirect
    const location =
      Number(id) <= 2 && stage !== 'b'
        ? `/legacy/${id}/${stage ? 'b' : 'a'}`
        : item(260 + Number(id))
    res.writeHead(301, { location })
    return res.end()
  }
  const reviewId = files.indexOf(path) + 1
  if (reviewId)
    return send('text/html', doc('<title>Workshop</title>', review(reviewId)))
  const n = inventory.indexOf(path)
  if (n < 0) {
    res.statusCode = path === '/retired' ? 410 : 404
    return res.end()
  }
  const header = {
    16: 'noindex',
    17: 'googlebot: noindex',
    46: 'bingbot: noindex',
    47: 'max-image-preview: none',
  }[n]
  if (header) res.setHeader('X-Robots-Tag', header)
  return send('text/html', detail(n, origin))
}
export async function serve(handler = respond) {
  const server = createServer((req, res) => handler(req, res, origin))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  }
}

export const bots = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-SearchBot',
  'PerplexityBot',
]
export const paths = ['/', '/members/data', '/members/open']
export async function perimeter(index) {
  const blocked = bots.filter((_, i) => (index + i) % 4 === 0)
  const restricted = bots.filter((_, i) => (index + i) % 4 === 1)
  const denied = bots.filter((_, i) => (i * 3 + index) % 5 === 0)
  const llms = index % 2 === 0
  const rules = [
    'User-agent: *\nAllow: /',
    ...blocked.map((agent) => `User-agent: ${agent}\nDisallow: /`),
    ...restricted.map(
      (agent) =>
        `User-agent: ${agent}\nDisallow: /members/\nAllow: /members/open`,
    ),
  ].join('\n\n')
  const http = await serve((req, res) => {
    const path = req.url
    res.setHeader('Content-Type', 'text/plain')
    if (path === '/robots.txt') return res.end(rules)
    if (path === '/llms.txt' && llms)
      return res.end('# Catalog\n\n> Product notes\n')
    if (!paths.includes(path)) {
      res.statusCode = 404
      return res.end()
    }
    if (denied.includes(req.headers['user-agent'])) res.statusCode = 403
    res.end('Fixture')
  })
  return {
    ...http,
    llms,
    allowed: (bot, path) =>
      !blocked.includes(bot) &&
      !(restricted.includes(bot) && path === '/members/data'),
    status: (bot) => (denied.includes(bot) ? 403 : 200),
  }
}

// Report every spoofed IP in the generated population. Keep the number of
// unique addresses below the report's 20-address per-family sample cap.
export function logFixture() {
  const populations = [
    ['Googlebot', '192.0.2.1', 3500, false],
    ['Googlebot', '192.0.2.2', 500, false],
    ['Googlebot', '203.0.113.1', 125, true],
    ['Googlebot', '203.0.113.2', 125, true],
    ['GPTBot', '198.51.100.1', 4000, false],
    ['GPTBot', '203.0.113.3', 250, true],
    ['Mozilla', '203.0.113.4', 1500, false],
  ]
  const labels = populations.flatMap(([agent, ip, n, spoofed]) =>
    Array.from({ length: n }, () => ({ agent, ip, spoofed })),
  )
  const lines = range(0, labels.length).map((i) => {
    const { ip, agent } = labels[(i * 2017) % labels.length]
    return `${ip} - - [13/Dec/2026:10:00:00 +0000] "GET /products/${1 + (i % 299)} HTTP/1.1" 200 52 "-" "${agent}/1.0"`
  })
  return { populations, text: `${lines.join('\n')}\n` }
}
export const dns = {
  reverse: async (ip) =>
    ({
      '192.0.2.2': ['crawl.fixture.googlebot.com'],
      '203.0.113.1': ['tenant.fixture.googleusercontent.com'],
    })[ip] ?? [],
  lookup: async (host) =>
    ({
      'crawl.fixture.googlebot.com': ['192.0.2.2'],
      'tenant.fixture.googleusercontent.com': ['203.0.113.1'],
    })[host] ?? [],
}
export const provider = async (url) => {
  const u = new URL(url)
  if (u.hostname === 'openai.com' && u.pathname === '/gptbot.json')
    return Response.json({ prefixes: [{ ipv4Prefix: '198.51.100.0/28' }] })
  if (u.hostname === 'developers.google.com')
    return Response.json({
      prefixes: [
        {
          ipv4Prefix: u.pathname.endsWith('/common-crawlers.json')
            ? '192.0.2.1/32'
            : '192.0.2.20/32',
        },
      ],
    })
  throw Error('Unexpected verification data source')
}
