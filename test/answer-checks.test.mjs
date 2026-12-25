import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scoreCitationReadiness } from '../dist/reports/aeo-readiness.js'
import { authorOf, editorialPage, parsePage } from '../dist/reports/ai-html.js'

const load = (body, head = '') =>
  editorialPage(
    parsePage({
      url: 'https://acme.test/guide',
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: `<!doctype html><html lang="en"><head><title>Guide</title>${head}</head><body><main>${body}</main></body></html>`,
    }),
  )
const check = (name, page) =>
  scoreCitationReadiness(page).checks.find((c) => c.check === name)
const ld = (value) =>
  `<script type="application/ld+json">${JSON.stringify(value)}</script>`
const article = (byline) =>
  `<h1>What is a pricing page?</h1>${byline}<p>A short opening paragraph that says what this guide covers and why.</p><h2>Why?</h2><p>Because buyers ask.</p>`

test('a definition may give an abbreviation or second name before the verb', () => {
  for (const sentence of [
    'Acme is a pricing tool for small teams.',
    'Answer engine optimization (AEO) is the work of making pages easy to quote.',
    'Domain Authority® (DA) is a ranking score.',
    'Search engine optimization (SEO) software is a group of tools.',
    'Customer acquisition cost, or CAC, is the cost of winning a customer.',
    'A service level agreement, also called an SLA, is a promise about uptime.',
    'SEO stands for search engine optimization.',
    'IF (intermittent fasting) is an eating pattern.',
  ])
    assert.equal(
      check('definition', load(`<h1>Guide</h1><p>${sentence}</p>`)).evidence,
      `"${sentence}"`,
    )
})

test('ordinary sentences are not definitions', () => {
  for (const sentence of [
    'This (AEO) is the work of a whole team.',
    'And understanding the basics is the first step.',
    'But because calls are a critical part of selling, prepare for them.',
    'Most of the tools we use are the result of research.',
    'One of those readers is a search engine.',
    'To the browser, also known as the client, the server is an API.',
    'Domain Authority (DA) is essential for planning.',
  ])
    assert.equal(
      check('definition', load(`<h1>Guide</h1><p>${sentence}</p>`)).pass,
      false,
      sentence,
    )
})

test('the author check finds the bylines that published articles use', () => {
  for (const [byline, name] of [
    [
      '<p class="byline">By Dana Reed, <time>May 1, 2026</time></p>',
      'Dana Reed',
    ],
    [
      '<span class="byline">by</span> <b class="author">Dana Reed</b>',
      'Dana Reed',
    ],
    ['<p class="post-author">By Dana Reed | May 1</p>', 'Dana Reed'],
    [
      '<div class="author-line"><p><a href="/about/">Dana Reed</a><span>Head of Marketing</span></p></div>',
      'Dana Reed',
    ],
    [
      '<div class="Post__authorList"><a href="https://social.test/dana">Dana Reed</a><span>API Team</span></div>',
      'Dana Reed',
    ],
    ['<div data-testid="authorName">Dana Reed</div>', 'Dana Reed'],
    ['<a href="/author/dana-reed/">Dana Reed</a>', 'Dana Reed'],
    [
      '<a href="/author/dana-reed"><p>Dana<!-- --> <!-- -->Reed</p><p>Sr. Manager, Web</p></a>',
      'Dana Reed',
    ],
    [
      '<h2>A subtitle in a second heading</h2><p class="authors">Dana Reed, Sam Lee, and Ana Bell</p>',
      'Dana Reed, Sam Lee, Ana Bell',
    ],
    [
      '<p class="c-byline">Medically reviewed by María del Carmen Ortiz</p>',
      'María del Carmen Ortiz',
    ],
    ['<p class="entry-author">山田太郎</p>', '山田太郎'],
  ])
    assert.equal(
      check('visible-author', load(article(byline))).evidence,
      `Byline: ${name}`,
    )
})

test('an author named in the markup counts as visible only when the page shows the name', () => {
  const byId = ld({
    '@graph': [
      { '@type': 'Article', author: { '@id': '#dana' } },
      { '@type': 'Person', '@id': '#dana', name: 'Dana Reed' },
    ],
  })
  const several = ld({
    '@type': 'Article',
    author: [
      { '@type': 'Person', name: 'Dana Reed' },
      { '@type': 'Person', name: 'Sam Lee' },
    ],
  })
  for (const head of [
    '<meta name="author" content="Dana Reed">',
    byId,
    several,
  ]) {
    const shown = load(article('<p><a href="/about/">Dana Reed</a></p>'), head)
    assert.equal(check('visible-author', shown).evidence, 'Byline: Dana Reed')
    const hidden = load(article(''), head)
    assert.deepEqual(
      [check('visible-author', hidden).pass, authorOf(hidden)],
      [false, 'Dana Reed'],
    )
  }
  const company = load(
    article('<p><strong>Acme Software</strong></p>'),
    ld({
      '@type': 'Article',
      author: { '@type': 'Organization', name: 'Acme Software' },
    }),
  )
  assert.equal(check('visible-author', company).pass, false)
  assert.equal(authorOf(company), 'Acme Software')
})

test('other people and other uses of the word are not the author', () => {
  for (const other of [
    '<div class="domain-authority">High Score</div>',
    '<div class="testimonial"><span class="author-name">Dana Reed</span></div>',
    '<blockquote><cite class="quote-author">Dana Reed</cite></blockquote>',
    '<span class="photo-author">Dana Reed</span>',
    '<p class="image-byline">Photo by Dana Reed</p>',
    '<div class="comment-author-name">Dana Reed</div>',
    '<a href="https://other.test/author/dana-reed/">Dana Reed</a>',
    `<p>Years ago <a href="/author/dana-reed/">Dana Reed</a> ${'wrote about this '.repeat(9)}</p>`,
    '<h3><a href="/other">Another post</a></h3><span class="card-author">Dana Reed</span>',
  ]) {
    const page = load(article(other))
    assert.deepEqual(
      [check('visible-author', page).evidence, authorOf(page)],
      ['No author shown.', ''],
      other,
    )
  }
  const later = load(
    `${article('')}<h2>More</h2><p class="related-author">Dana Reed</p>`,
  )
  assert.equal(check('visible-author', later).pass, false)
})
