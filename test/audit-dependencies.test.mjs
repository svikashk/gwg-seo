import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ACCEPTED,
  unaccepted,
  unexpectedUses,
} from '../scripts/audit-dependencies.mjs'

const report = () => ({
  vulnerabilities: {
    domutils: {
      nodes: [ACCEPTED.path],
      via: ACCEPTED.advisories.map((id) => ({
        url: `https://github.com/advisories/${id}`,
      })),
    },
    htmlparser2: { nodes: [], via: ['domutils'] },
    linkedom: { nodes: [], via: ['htmlparser2'] },
  },
})

test('the audit exception covers only the known advisories in the known place', () => {
  assert.deepEqual(unaccepted(report()), [])
  const moved = report()
  moved.vulnerabilities.domutils.nodes.push('node_modules/domutils')
  assert.equal(unaccepted(moved).length, 1)
  const added = report()
  added.vulnerabilities.domutils.via.push({
    url: 'https://github.com/advisories/GHSA-new',
  })
  assert.equal(unaccepted(added).length, 1)
  const other = report()
  other.vulnerabilities.hono = {
    nodes: [],
    via: [{ url: 'https://github.com/advisories/x' }],
  }
  assert.equal(unaccepted(other).length, 1)
  const direct = report()
  direct.vulnerabilities.linkedom.via.push({
    url: 'https://github.com/advisories/y',
  })
  assert.equal(unaccepted(direct).length, 1)
})

test('a failed audit or an unneeded exception does not pass', () => {
  assert.equal(unaccepted(undefined).length, 1)
  assert.equal(unaccepted({ vulnerabilities: {} }).length, 1)
})

test('any new use of htmlparser2 inside linkedom is reported', () => {
  const now =
    "import * as HTMLParser2 from 'htmlparser2';\nconst {Parser} = HTMLParser2;\n"
  assert.deepEqual(unexpectedUses(now), [])
  assert.equal(
    unexpectedUses(`${now}HTMLParser2.DomUtils.textContent(node)`).length,
    1,
  )
  assert.equal(
    unexpectedUses("import { getFeed } from 'htmlparser2'").length,
    1,
  )
})
