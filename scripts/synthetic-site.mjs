// Deterministic synthetic website for large-crawl tests and benchmarks.
// Every page is generated from its path, and the generator computes the exact
// truth (records, statuses, depths, duplicates, orphans) by walking the same
// link graph the HTML exposes.

/**
 * @param {number} target approximate number of HTML pages that return 200
 */
export function createSite(target = 100_000) {
  const small = target < 5000
  const perPage = small ? 10 : 50
  const categories = Math.max(2, Math.min(50, Math.floor(target / 200)))
  const orphans = Math.max(2, Math.floor(target * 0.005))
  let products = Math.floor(((target - 1 - orphans) * perPage) / (perPage + 1))
  let perCat = Math.floor(products / categories)
  if (perCat % 2) perCat--
  products = perCat * categories
  const listPages = Math.ceil(perCat / perPage)
  const listId = (cat, page) => cat * listPages + (page - 1)

  const productKind = (id) => {
    if (id >= products) return 'orphan'
    if (id % 100 === 10 || id % 100 === 11) return 'dup-title'
    if (id % 100 === 20 || id % 100 === 21) return 'dup-content'
    if (id % 97 === 5) return 'noindex'
    return 'plain'
  }
  const nav = () => {
    const links = ['/']
    for (let c = 0; c < categories; c++) links.push(`/c/${c}/`)
    return links
  }

  /** @returns {{status:number, location?:string, title?:string, description?:string, bodyKey?:string, links?:string[], noindex?:boolean} | undefined} */
  function page(path) {
    if (path === '/')
      return {
        status: 200,
        title: 'Synthetic store home',
        description: 'Home of the synthetic store',
        bodyKey: 'home',
        links: [...nav(), '/private/a/', '/private/b/'],
      }
    let m = /^\/c\/(\d+)\/(?:page\/(\d+)\/)?$/.exec(path)
    if (m) {
      const cat = Number(m[1]),
        p = m[2] ? Number(m[2]) : 1
      if (cat >= categories || p < 2 === Boolean(m[2]) || p > listPages)
        return undefined
      const id = listId(cat, p)
      const first = cat * perCat + (p - 1) * perPage
      const links = [...nav()]
      for (
        let i = first;
        i < Math.min(first + perPage, (cat + 1) * perCat);
        i++
      )
        links.push(`/p/${i}/`)
      if (p > 1) links.push(p === 2 ? `/c/${cat}/` : `/c/${cat}/page/${p - 1}/`)
      if (p < listPages) links.push(`/c/${cat}/page/${p + 1}/`)
      if (id % 10 === 3) links.push(`/gone/${id}/`)
      if (id % 10 === 5) links.push(`/old/${id}/`)
      if (id % 20 === 7) links.push(`/older/${id}/`)
      return {
        status: 200,
        title: `Category ${cat} page ${p}`,
        description: `Products in category ${cat}, page ${p}`,
        bodyKey: `list-${cat}-${p}`,
        links,
      }
    }
    m = /^\/p\/(\d+)\/$/.exec(path)
    if (m) {
      const id = Number(m[1])
      if (id >= products + orphans) return undefined
      const kind = productKind(id)
      const links = [...nav()]
      if (kind !== 'orphan' && kind !== 'dup-content')
        for (const d of [-1, 1, 7])
          if (id + d >= 0 && id + d < products) links.push(`/p/${id + d}/`)
      const group = Math.floor(id / 100)
      return {
        status: 200,
        title:
          kind === 'dup-title'
            ? `Shared title group ${group}`
            : `Product ${id}`,
        description: `Description for product ${id}`,
        bodyKey: kind === 'dup-content' ? `bundle-${group}` : `product-${id}`,
        noindex: kind === 'noindex',
        links,
      }
    }
    m = /^\/gone\/(\d+)\/$/.exec(path)
    if (m) return { status: 404 }
    m = /^\/old\/(\d+)\/$/.exec(path)
    if (m) return { status: 301, location: firstProductOf(Number(m[1]), 0) }
    m = /^\/older\/(\d+)\/$/.exec(path)
    if (m) return { status: 301, location: `/old2/${m[1]}/` }
    m = /^\/old2\/(\d+)\/$/.exec(path)
    if (m) return { status: 301, location: firstProductOf(Number(m[1]), 1) }
    return undefined
  }
  function firstProductOf(id, offset) {
    const cat = Math.floor(id / listPages),
      p = (id % listPages) + 1
    return `/p/${cat * perCat + (p - 1) * perPage + offset}/`
  }
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  // In the recovery benchmark, adjacent products represent a pair of
  // translations. The English variant uses HTML, the French variant HTTP.
  // Reserve the first 80 IDs for deliberate pathologies and leave noindex
  // products and their partners out of the known-good sample.
  function alternateSet(path, fixtures, origin) {
    const match = /^\/p\/(\d+)\/$/.exec(path)
    if (!match) return
    const id = Number(match[1])
    let labels = fixtures.get(path)
    if (id >= 80) {
      const en = id - (id % 2)
      if (
        en + 1 >= products + orphans ||
        productKind(en) === 'noindex' ||
        productKind(en + 1) === 'noindex'
      )
        return
      labels = {
        en: `/p/${en}/`,
        fr: `/p/${en + 1}/`,
        'x-default': `/p/${en}/`,
      }
    }
    if (!labels) return
    const http = id % 2 === 1
    const links = Object.entries(labels).map(([language, target]) => {
      const href = new URL(target, origin).href
      return http
        ? `<${href}>; rel="alternate"; hreflang="${language}"`
        : `<link rel="alternate" hreflang="${language}" href="${esc(href).replace(/"/g, '&quot;')}">`
    })
    return http ? { header: links.join(', ') } : { html: links.join('') }
  }

  function html(path, targets = [], alternates = '') {
    const pg = page(path)
    if (!pg) return { status: 404, body: notFound }
    if (pg.status !== 200)
      return {
        status: pg.status,
        location: pg.location,
        body: pg.status === 404 ? notFound : '',
      }
    const body = pg.bodyKey
    const canonicals = targets
      .map(
        (href) =>
          `<link rel="canonical" href="${esc(href).replace(/"/g, '&quot;')}">`,
      )
      .join('')
    const items = pg.links
      .map((l) => `<li><a href="${l}">${linkText(l)}</a></li>`)
      .join('')
    return {
      status: 200,
      body: `<!doctype html><html lang="en"><head><title>${esc(pg.title)}</title><meta name="description" content="${esc(pg.description)}">${pg.noindex ? '<meta name="robots" content="noindex">' : ''}${canonicals}${alternates}</head><body><h1>${esc(heading(body))}</h1><p>${esc(paragraph(body))}</p><ul>${items}</ul></body></html>`,
    }
  }
  const notFound =
    '<!doctype html><html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>'
  const heading = (key) => `Heading for ${key}`
  const paragraph = (key) =>
    `This page is about ${key}. It has a few sentences of copy so the word count is realistic for ${key}.`
  const linkText = (l) =>
    l === '/'
      ? 'Home'
      : l.startsWith('/c/')
        ? `Category ${l.split('/')[2]}`
        : 'Item'

  const sitemapUrls = () => {
    const out = ['/']
    for (let c = 0; c < categories; c++) out.push(`/c/${c}/`)
    for (let i = 0; i < products + orphans; i++) out.push(`/p/${i}/`)
    return out
  }

  /** Exact truth by 0-1 BFS (redirect hops keep depth) plus the sitemap. */
  function truth() {
    const depth = new Map([['/', 0]])
    const deque = ['/']
    let head = 0
    while (head < deque.length) {
      const path = deque[head++]
      if (path.startsWith('/private/')) continue
      const pg = page(path)
      if (!pg) continue
      const d = depth.get(path)
      if (pg.status === 301) {
        if (!depth.has(pg.location)) {
          depth.set(pg.location, d)
          deque.push(pg.location)
        }
        continue
      }
      if (pg.status !== 200) continue
      for (const l of pg.links)
        if (!depth.has(l)) {
          depth.set(l, d + 1)
          deque.push(l)
        }
    }
    const records = new Map(depth)
    for (const u of sitemapUrls()) if (!records.has(u)) records.set(u, -1)
    const counts = {
      records: records.size,
      ok: 0,
      notFound: 0,
      redirects: 0,
      blocked: 0,
      noindex: 0,
      orphans: 0,
      redirectChains: 0,
      byDepth: {},
    }
    const titles = new Map(),
      bodies = new Map(),
      descriptions = new Map()
    for (const [path, d] of records) {
      const key = d < 0 ? 'sitemap-only' : String(d)
      counts.byDepth[key] = (counts.byDepth[key] ?? 0) + 1
      if (path.startsWith('/private/')) {
        counts.blocked++
        continue
      }
      const pg = page(path)
      if (!pg || pg.status === 404) counts.notFound++
      else if (pg.status === 301) {
        counts.redirects++
        if (path.startsWith('/older/')) counts.redirectChains++
      } else {
        counts.ok++
        if (pg.noindex) counts.noindex++
        if (d < 0) counts.orphans++
        titles.set(pg.title, (titles.get(pg.title) ?? 0) + 1)
        bodies.set(pg.bodyKey, (bodies.get(pg.bodyKey) ?? 0) + 1)
        descriptions.set(
          pg.description,
          (descriptions.get(pg.description) ?? 0) + 1,
        )
      }
    }
    const dup = (m) => {
      let groups = 0,
        pages = 0
      for (const n of m.values())
        if (n > 1) {
          groups++
          pages += n
        }
      return { groups, pages }
    }
    return {
      ...counts,
      duplicateTitles: dup(titles),
      duplicateContent: dup(bodies),
      duplicateDescriptions: dup(descriptions),
    }
  }

  /** Request handler; `hits` counts requests per path. */
  function handler(base, hits, canonicalTargets, languageFixtures) {
    const urls = sitemapUrls()
    return (req, res) => {
      const path = new URL(req.url, 'http://x').pathname
      hits.set(path, (hits.get(path) ?? 0) + 1)
      if (path === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        return res.end(
          `User-agent: *\nDisallow: /private/\n\nSitemap: ${base()}/sitemap-index.xml\n`,
        )
      }
      const chunk = 10_000
      if (path === '/sitemap-index.xml') {
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        let body =
          '<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
        for (let i = 0; i * chunk < urls.length; i++)
          body += `<sitemap><loc>${base()}/sitemap-${i}.xml</loc></sitemap>`
        return res.end(`${body}</sitemapindex>`)
      }
      const sm = /^\/sitemap-(\d+)\.xml$/.exec(path)
      if (sm) {
        const i = Number(sm[1])
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        const body = urls
          .slice(i * chunk, (i + 1) * chunk)
          .map((u) => `<url><loc>${base()}${u}</loc></url>`)
          .join('')
        return res.end(
          `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</urlset>`,
        )
      }
      const alternates =
        languageFixtures && alternateSet(path, languageFixtures, base())
      const out = html(path, canonicalTargets?.get(path), alternates?.html)
      const headers = { 'Content-Type': 'text/html; charset=utf-8' }
      if (out.location) headers.Location = out.location
      if (alternates?.header) headers.Link = alternates.header
      res.writeHead(out.status, headers)
      res.end(out.body)
    }
  }

  return {
    handler,
    truth,
    page,
    shape: { categories, perPage, listPages, products, orphans },
  }
}
