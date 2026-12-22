import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { setRenderer } from '../dist/browser.js'
import { runReport } from '../dist/index.js'
import { TRIAL } from '../dist/reports/buyer-data.js'
import {
  hiddenPriceSigns,
  limitsIn,
  linesOf,
  offersIn,
  passagesOf,
  planPrices,
  pricesIn,
  rank,
  statementMatch,
  toolsIn,
} from '../dist/reports/buyer-extract.js'
import { priceConflicts, scoreCandidate } from '../dist/reports/buyer-test.js'

const ctx = { network: { allowPrivate: true } }
const servers = []
const filler = 'Our team helps you get value from day one. '.repeat(20)
const page = (title, body, head = '') =>
  `<!doctype html><html lang="en"><head><title>${title}</title>${head}</head><body>${body}</body></html>`
const NAV =
  '<nav><a href="/pricing">Pricing</a><a href="/integrations">Integrations</a><a href="/security">Security</a><a href="/docs">Docs</a><a href="/demo">Book a demo</a><a href="/blog/pricing">Pricing</a></nav>'
const GOOD = {
  '/robots.txt': ['text/plain', 'User-agent: *\nAllow: /'],
  '/llms.txt': [
    'text/plain',
    '# Acme\n> Acme is a CRM for sales teams\n\n## Pricing\n- Pro: $99 per month\n',
  ],
  '/': page(
    'Acme | CRM for sales teams',
    `${NAV}<main><h1>The CRM for sales teams</h1><p>${filler}</p></main>`,
    '<meta name="description" content="Acme is CRM software for sales teams."><meta property="og:site_name" content="Acme">',
  ),
  '/pricing': page(
    'Pricing',
    `${NAV}<main><h1>Pricing</h1><h3>Free</h3><p>$0</p><h3>Starter</h3><div><span>$</span><span>49</span></div><div>per user / month</div><p>Up to 5 users, 1,000 contacts</p><h3>Pro</h3><div>$89/month</div><p>25 seats</p><p>${filler}</p></main>`,
  ),
  '/integrations': page(
    'Integrations',
    `${NAV}<main><h1>Integrations</h1><img alt="Salesforce" src="/s.png"><img alt="Slack" src="/t.png"><p>${filler}</p></main>`,
  ),
  '/security': page(
    'Security',
    `<main><h1>Security</h1><p>Acme is SOC 2 Type II certified and follows GDPR. ${filler}</p></main>`,
  ),
  '/docs': page('Acme API docs', `<main><h1>API</h1><p>${filler}</p></main>`),
  '/demo': page(
    'Demo',
    `<main><h1>Book a demo</h1><form><input name="email" required><input name="name"><input type="hidden" name="x"></form><p>${filler}</p></main>`,
  ),
}
async function serve(routes) {
  const hits = []
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    hits.push(`${req.method} ${path}`)
    const hit = routes[path]
    if (!hit) {
      res.writeHead(404, { 'Content-Type': 'text/html' })
      return res.end('<title>404</title>')
    }
    if (typeof hit === 'number') {
      res.writeHead(hit, { 'Content-Type': 'text/html' })
      return res.end('no')
    }
    const [type, body] = Array.isArray(hit) ? hit : ['text/html', hit]
    res.writeHead(200, { 'Content-Type': type })
    res.end(body)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  servers.push(server)
  return { url: `http://127.0.0.1:${server.address().port}/`, hits }
}
let good
before(async () => {
  good = await serve(GOOD)
})
after(() => {
  setRenderer(undefined)
  for (const s of servers) s.close()
})
const byId = (r) => Object.fromEntries(r.data.questions.map((q) => [q.id, q]))

test('answers all eight questions with evidence and flags a price conflict', async () => {
  const r = await runReport('ai.buyer-test', { url: good.url }, ctx)
  const q = byId(r)
  assert.equal(r.data.questions.length, 8)
  assert.equal(q.price.status, 'conflicting')
  assert.equal(r.data.conflicts[0].plan, 'Pro')
  assert.equal(r.data.conflicts[0].other.amount, 99)
  assert.match(q.price.answer, /Starter USD 49/)
  for (const id of [
    'what',
    'limits',
    'trial',
    'integrations',
    'security',
    'docs',
    'sales',
  ])
    assert.equal(q[id].status, 'answerable', id)
  assert.match(q.integrations.answer, /Salesforce, Slack/)
  assert.match(q.security.answer, /SOC 2 Type II/)
  assert.match(q.sales.answer, /2 fields \(1 marked required\)/)
  assert.ok(q.price.excerpt && q.price.url.endsWith('/pricing'))
  assert.equal(q.price.retrieval.factRank, 1)
  assert.equal(r.coverage.status, 'complete')
  const s = r.data.summary
  assert.equal(
    s.answerable +
      s.conflicting +
      s.javascriptOnly +
      s.blocked +
      s.notPublished +
      s.notFound,
    8,
  )
})
test('only sends GET requests and ignores the blog page about pricing', () => {
  assert.ok(good.hits.every((h) => h.startsWith('GET ')))
  assert.ok(!good.hits.includes('GET /blog/pricing'))
})

test('never calls a price unpublished when the page hints at a hidden one', async () => {
  const hidden = await serve({
    ...GOOD,
    '/llms.txt': 404,
    '/pricing': page(
      'Pricing',
      `<main><h1>Pricing</h1><h3>Pro</h3><p>per user / month, billed annually</p><h3>Enterprise</h3><p>Contact sales</p><p>${filler}</p></main>`,
    ),
  })
  const q = byId(await runReport('ai.buyer-test', { url: hidden.url }, ctx))
  assert.equal(q.price.status, 'not-found')
  assert.match(q.price.notes.join(' '), /no amount/)
  const quiet = await serve({
    ...GOOD,
    '/llms.txt': 404,
    '/pricing': page(
      'Pricing',
      `<main><h1>Pricing</h1><p>Every team is different. Contact sales for a quote. ${filler}</p></main>`,
    ),
  })
  const p = byId(await runReport('ai.buyer-test', { url: quiet.url }, ctx))
  assert.equal(p.price.status, 'not-published')
})

test('rendering turns a missing price into a JavaScript-only answer', async () => {
  const shell = await serve({
    ...GOOD,
    '/llms.txt': 404,
    '/pricing': page('Pricing', '<div id="root"></div>'),
  })
  setRenderer(async () => ({
    render: async (u) => ({
      url: u,
      finalUrl: u,
      status: 200,
      html: GOOD['/pricing'],
      blockedRequests: 0,
      requests: 1,
      timeMs: 1,
    }),
    close: async () => {},
  }))
  const r = await runReport(
    'ai.buyer-test',
    { url: shell.url, render: true },
    ctx,
  )
  setRenderer(undefined)
  assert.equal(byId(r).price.status, 'javascript-only')
  assert.equal(r.data.rendering, 'done')
  const plain = byId(await runReport('ai.buyer-test', { url: shell.url }, ctx))
  assert.equal(plain.price.status, 'not-found')
})

test('separates a refused page and an agent disallow from a missing answer', async () => {
  const wall = await serve({
    ...GOOD,
    '/pricing': 403,
    '/plans': 403,
    '/llms.txt': 404,
  })
  const w = byId(await runReport('ai.buyer-test', { url: wall.url }, ctx))
  assert.equal(w.price.status, 'blocked')
  assert.match(w.price.rule, /403/)
  const rules = await serve({
    ...GOOD,
    '/robots.txt': [
      'text/plain',
      'User-agent: ChatGPT-User\nUser-agent: Claude-User\nUser-agent: Perplexity-User\nDisallow: /pricing\n',
    ],
  })
  const b = byId(await runReport('ai.buyer-test', { url: rules.url }, ctx))
  assert.equal(b.limits.status, 'blocked')
  assert.match(b.limits.rule, /robots\.txt disallows every/)
  assert.equal(b.security.status, 'answerable')
})

test('a script-loaded form is not a readable contact route', async () => {
  const s = await serve({
    ...GOOD,
    '/demo': page(
      'Demo',
      `<main><h1>Demo</h1><p>${filler}</p><script src="https://js.hsforms.net/forms/v2.js"></script></main>`,
    ),
  })
  const q = byId(await runReport('ai.buyer-test', { url: s.url }, ctx))
  assert.equal(q.sales.status, 'javascript-only')
  assert.match(q.sales.rule, /HubSpot Forms/)
})

test('an app shell that answers every path is not evidence', async () => {
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/robots.txt' ? 404 : 200, {
      'Content-Type': 'text/html',
    })
    res.end(page('Welcome', '<div id="root">Loading</div>'))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  servers.push(server)
  const r = await runReport(
    'ai.buyer-test',
    { url: `http://127.0.0.1:${server.address().port}/` },
    ctx,
  )
  assert.equal(r.data.summary.answerable, 0)
  assert.equal(byId(r).docs.status, 'not-found')
})

test('refuses private addresses by default and pricing pages on other sites', async () => {
  await assert.rejects(runReport('ai.buyer-test', { url: good.url }))
  await assert.rejects(
    runReport(
      'ai.buyer-test',
      { url: good.url, pricingUrl: 'https://example.com/pricing' },
      ctx,
    ),
    /same site/,
  )
})

test('price parsing keeps prices and drops funding, savings and magnitudes', () => {
  assert.deepEqual(
    pricesIn('$3K per year').map((p) => p.amount),
    [3000],
  )
  assert.equal(pricesIn('$10M raised').length, 0)
  assert.equal(planPrices('Acme raised $500').length, 0)
  assert.equal(pricesIn('49,00 € / month')[0].amount, 49)
  assert.equal(pricesIn('$1,250/mo')[0].amount, 1250)
  const card = planPrices('Pro\n$59\nper user\n/month')
  assert.equal(card[0].plan, 'Pro')
  assert.ok(card[0].billed)
})
test('hidden price signs, limits, tools and questions', () => {
  assert.ok(hiddenPriceSigns('<script>{"price": 49}</script>', '').length)
  assert.ok(hiddenPriceSigns('<b data-monthly-price="$59"></b>', '').length)
  assert.equal(
    hiddenPriceSigns('<p>Hi</p>', 'Per user pricing model').length,
    0,
  )
  assert.deepEqual(limitsIn('Up to 5 users and $30 per user'), [
    'Up to 5 users',
  ])
  assert.deepEqual(toolsIn('Clay and Salesforce', true), ['Salesforce'])
  assert.equal(statementMatch('Do you offer a free trial? No.', TRIAL), '')
  assert.equal(
    statementMatch('It has a free trial today.', TRIAL),
    'free trial',
  )
})
test('monthly and annual amounts of one plan are not a conflict', () => {
  const shown = { url: 'u', text: 'Pro\n$50/month' }
  const offer = (amount) => [
    {
      url: 'u',
      source: 'JSON-LD',
      prices: [{ name: 'Pro', amount, currency: 'USD' }],
    },
  ]
  assert.equal(priceConflicts(shown, offer(600)).length, 0)
  assert.equal(priceConflicts(shown, offer(39)).length, 1)
  assert.equal(
    offersIn([
      {
        '@type': 'Product',
        name: 'Pro',
        offers: { '@type': 'Offer', price: '39', priceCurrency: 'USD' },
      },
    ])[0].name,
    'Pro',
  )
})
test('discovery scores and passage ranking are stable', () => {
  const s = (u, a = '') => scoreCandidate('pricing', u, a, 'acme.com')
  assert.ok(
    s('https://acme.com/pricing', 'Pricing') > s('https://acme.com/x/pricing'),
  )
  assert.equal(s('https://acme.com/blog/pricing', 'Pricing'), 0)
  assert.equal(s('https://other.com/pricing', 'Pricing'), 0)
  assert.ok(
    scoreCandidate('docs', 'https://docs.acme.com/', 'Docs', 'acme.com') > 0,
  )
  const lines = linesOf(
    '<nav>pricing price</nav><h2>Story</h2><p>Hello there</p><h2>Pricing</h2><p>The price is low</p>',
  )
  const passages = passagesOf('u', lines)
  assert.ok(passages[0].chrome)
  assert.match(
    rank(
      'price',
      passages.filter((p) => !p.chrome),
    )[0].passage.text,
    /price is low/,
  )
})

test('figures next to other numbers do not become limits, integrations or contacts', async () => {
  const x = await import('../dist/reports/buyer-extract.js')
  assert.deepEqual(
    x.limitsIn(
      'US$ 149\nAI agents\n$899\nContact sales\nGet started in 2 minutes',
    ),
    [],
  )
  assert.deepEqual(
    x.limitsIn('How 2,000+ teams run revenue\nTrusted on 18K+ campaigns'),
    [],
  )
  assert.deepEqual(x.limitsIn('Up to 5 users'), ['Up to 5 users'])
  assert.deepEqual(x.toolsIn('Copper works with Zapier', false, 'Copper CRM'), [
    'Zapier',
  ])
  assert.deepEqual(x.toolsIn('Ashby and Slack', false, 'Ashbyhq'), ['Slack'])
})

test('a pricing FAQ answers the trial question in either direction', async () => {
  const { trialReply } = await import('../dist/reports/buyer-extract.js')
  assert.equal(
    trialReply('Is there a free trial?\nNo. Setup needs our team.')?.answer,
    'no',
  )
  assert.equal(
    trialReply('Do you offer a free trial? Yes, 14 days.')?.answer,
    'yes',
  )
  assert.equal(trialReply('Is there a free trial?\nPricing'), undefined)
})

test('marketing API pages and help centres need API content to count as docs', async () => {
  const { readsLikeDocs, scoreCandidate } = await import(
    '../dist/reports/buyer-test.js'
  )
  assert.equal(readsLikeDocs('https://docs.example.com/', ''), true)
  assert.equal(
    readsLikeDocs('https://help.example.com/', 'Reset your password'),
    false,
  )
  assert.equal(
    readsLikeDocs(
      'https://help.example.com/',
      'Create API keys. Subscribe to webhooks.',
    ),
    true,
  )
  assert.equal(
    scoreCandidate(
      'contact',
      'https://example.com/cdn-cgi/l/email-protection',
      'Contact us',
      'example.com',
    ),
    0,
  )
})
