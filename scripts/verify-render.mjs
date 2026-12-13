/** Opt-in smoke test for the optional Playwright installation, without remote pages. */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { runReport } from '../dist/index.js'

const server = createServer((req, res) => {
  if (req.url === '/robots.txt') return res.end('User-agent: *\nAllow: /')
  res.setHeader('Content-Type', 'text/html')
  res.end(`<!doctype html><html><head><title>Original</title></head><body><h1>Before</h1><script>
 document.title='Rendered title';
 document.body.insertAdjacentHTML('beforeend','<p>${'Visible after rendering. '.repeat(60)}</p><a href="/more">Read more</a>')
 </script></body></html>`)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
try {
  const r = await runReport(
    'site.render-compare',
    { url: `http://127.0.0.1:${server.address().port}/`, maxPages: 1 },
    { network: { allowPrivate: true } },
  )
  assert.equal(r.data.pages.length, 1)
  assert.ok(r.data.pages[0].rawWordShare < 0.1)
  assert.ok(r.data.pages[0].changedFields.includes('title'))
  assert.ok(r.findings.some((f) => f.code === 'js-dependent-content'))
  console.log(
    'Verified script-generated title and text against original HTML in Chromium.',
  )
} finally {
  server.close()
}
