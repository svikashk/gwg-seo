import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildDigest } from '../scripts/benchmark/digest.mjs'
import {
  assertBuild,
  verify,
  verifyIntegrity,
} from '../scripts/benchmark/verify.mjs'

const record = JSON.parse(
  readFileSync(
    new URL('../docs/benchmark-results.json', import.meta.url),
    'utf8',
  ),
)

test('the recorded local benchmark reconciles both GWG builds and all five tasks', () => {
  assert.equal(verify(record, true), true)
  const alone = structuredClone(record)
  alone.engines.shift()
  assert.equal(verify(alone, true), true)
})

function rejected(change, index = 1) {
  const copy = structuredClone(record)
  change(copy.engines[index], copy)
  assert.throws(() => verify(copy, true))
}

test('audit paths and coverage are checked separately from the totals on both builds', () => {
  for (const i of [0, 1]) {
    rejected((e) => {
      e.T1.precision = 0
    }, i)
    rejected((e) => {
      e.T1.byCode['canonical-loop'].observed[0] = '/products/13'
    }, i)
    rejected((e) => {
      e.T1.runs[0].findings++
    }, i)
    rejected((e) => {
      e.T1.runs[0].reportId = e.T1.runs[1].reportId
    }, i)
    rejected((e) => {
      e.T1.byCode['indexing-directive'].extra.push('/products/13')
    }, i)
    rejected((e) => {
      e.T1.rendered = 0
    }, i)
  }
})
test('recorded policy and HTTP decisions reconcile at origin, file, agent and path level', () => {
  rejected((e) => {
    e.T4.byAgent.GPTBot.correct = 0
  })
  rejected((e) => {
    e.T4.results[0].reported = !e.T4.results[0].llms
  })
  rejected((e) => {
    e.T4.results[1].origin = 0
  })
  rejected((e) => {
    e.T4.observations['0 GPTBot /'].allowed = true
  })
  rejected((e) => {
    e.T4.observations['0 GPTBot /'].status = 200
  })
  rejected((e) => {
    delete e.T4.observations['1 GPTBot /']
  })
  rejected((e) => {
    e.T4.unknown.push('0 GPTBot /')
  })
})
test('a spoofed hit total alone cannot replace specific source addresses and family evidence', () => {
  rejected((e) => {
    e.T5.found[0].ip = '192.0.2.252'
  })
  rejected((e) => {
    e.T5.found[0].ip = e.T5.found[1].ip
  })
  rejected((e) => {
    e.T5.found[0].family = 'OpenAI GPTBot'
  })
  rejected((e) => {
    e.T5.crawlers[0].verified--
  })
  rejected((e) => {
    e.T5.found[0].hits = -1
  })
  rejected((e) => {
    e.T5.recall = 1
  }, 0)
})
test('schema evidence and timed CLI trials reject substituted paths, duplicates and missing checks', () => {
  rejected((e) => {
    e.T11.observed[0] = 'offers.price /reviews/2'
  })
  rejected((e) => {
    e.T11.observed.push(e.T11.observed[0])
  })
  rejected((e) => {
    e.T11.missing = []
  }, 0)
  rejected((e) => {
    e.T12.observations[0].ms++
  })
  rejected((e) => {
    e.T12.observations[1].path = '/products/11'
  })
  rejected((e) => {
    e.T12.observations[2].verify = ''
  })
  rejected((e) => {
    e.T12.observations[3].status = 503
  })
  rejected((e) => {
    e.T12.observations.pop()
  })
  rejected((e) => {
    e.T12.processMs[0] = e.T12.observations[0].ms = 300000
  })
})
test('summary-only benchmark files cannot pass the observation gate or silently downgrade a full record', () => {
  const copy = structuredClone(record)
  delete copy.evidenceVersion
  assert.throws(() => verify(copy), /version/)
  for (const e of copy.engines) {
    for (const row of Object.values(e.T1.byCode)) delete row.observed
    delete e.T4.observations
    delete e.T12.observations
  }
  assert.equal(verify(copy), false)
  assert.throws(() => verify(copy, true), /evidenceVersion/)
  copy.engines[1].T4.byAgent.GPTBot.correct = 0
  assert.throws(() => verify(copy))
})

test('matching a recorded build checks JavaScript paths and bytes without executing the comparison build', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gwg-benchmark-proof-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const check = () => assertBuild(record, 'candidate', root)
  await assert.rejects(check, /dist directory/)
  await writeFile(join(root, 'index.js'), "throw Error('must not run')")
  await writeFile(join(root, 'cli.js'), '// fixture')
  await assert.rejects(check, /digest mismatch/)
  const copy = structuredClone(record)
  copy.engines[1].digest = await buildDigest(root)
  await assertBuild(copy, 'candidate', root)
  await writeFile(join(root, 'cli.js'), '// changed')
  await assert.rejects(
    () => assertBuild(copy, 'candidate', root),
    /digest mismatch/,
  )
  await writeFile(join(root, 'cli.js'), '// fixture')
  await writeFile(join(root, 'extra.js'), '// extra')
  await assert.rejects(
    () => assertBuild(copy, 'candidate', root),
    /digest mismatch/,
  )
  await assert.rejects(
    () => assertBuild({ engines: copy.engines.slice(1) }, 'baseline', root),
    /Missing baseline/,
  )
})

test('balanced T5 totals, a repeated T1 path and blank T12 advice cannot establish candidate success', () => {
  rejected((e) => {
    const crawler = e.T5.crawlers[0]
    crawler.unverifiable += crawler.verified
    crawler.verified = 0
  })
  rejected((e) => {
    const paths = e.T1.byCode['canonical-loop'].observed
    paths.push(paths[0])
    e.T1.runs.find((r) => r.reportId === 'site.canonicals').findings++
  })
  for (const text of [' '.repeat(22), 'A sentence unrelated to this check.'])
    rejected((e) => {
      e.T12.observations[0].verify = text
    })
  assert.throws(() => verify(record, true, false, true), /evidenceVersion 4/)
  rejected((e) => {
    e.T5.identities = []
  })
  rejected((e) => {
    e.T1.runs[0].evidence = []
  })
})

// Exercise v4 detail reconciliation in isolation. This intentionally small
// test input is not a complete benchmark and never counts as a measured run.
function details() {
  const code = 'hreflang-no-return'
  const path = '/products/18'
  return {
    label: 'candidate',
    T1: {
      byCode: {
        [code]: { observed: [path, path] },
        'orphan-page': { observed: ['/products/299'] },
      },
      runs: [
        {
          reportId: 'site.hreflang',
          findings: 2,
          evidence: [
            { code, path, language: 'fr' },
            { code, path, language: 'x-default' },
          ],
        },
        {
          reportId: 'site.internal-links',
          findings: 2,
          evidence: [
            { code: 'orphan-page', path: '/products/299' },
            { code: 'unscored' },
          ],
        },
      ],
      unscoredFindings: { unscored: 1 },
    },
    T5: {
      ...structuredClone(record.engines[1].T5),
      identities: [
        ['Google', '192.0.2.1', 'verified'],
        ['Google', '192.0.2.2', 'verified'],
        ['Google', '203.0.113.1', 'spoofed'],
        ['Google', '203.0.113.2', 'spoofed'],
        ['OpenAI GPTBot', '198.51.100.1', 'verified'],
        ['OpenAI GPTBot', '203.0.113.3', 'spoofed'],
      ].map(([family, ip, verdict]) => ({ family, ip, verdict })),
    },
  }
}
test('v4 requires the emitting report and distinct hreflang evidence even when totals balance', () => {
  verifyIntegrity(details())
  const one = details()
  one.T1.runs[0].evidence.pop()
  one.T1.runs[0].findings--
  one.T1.byCode['hreflang-no-return'].observed.pop()
  assert.throws(() => verifyIntegrity(one), /T1 missing return annotation/)
  for (const mutate of [
    ([a, b]) => {
      a.findings--
      b.findings++
    },
    ([a, b]) => {
      a.evidence[0] = b.evidence[0]
    },
    ([a]) => {
      a.evidence[0].language = 'x-default'
    },
    ([a]) => {
      delete a.evidence[1].language
    },
    ([, b]) => {
      b.evidence[0].path = '/products/10'
    },
    ([, b]) => {
      b.evidence[1].code = 'substitute'
    },
  ]) {
    const e = details()
    mutate(e.T1.runs)
    assert.throws(() => verifyIntegrity(e), /T1/)
  }
})
test('v4 checks crawler decisions against per-IP controls and family totals', () => {
  for (const mutate of [
    (t) => {
      t.identities.pop()
    },
    (t) => {
      t.identities[0].ip = t.identities[1].ip
    },
    (t) => {
      t.identities[0].family = 'OpenAI GPTBot'
    },
    (t) => {
      t.identities[0].verdict = 'unverifiable'
    },
    (t) => {
      t.found[0].hits--
    },
    (t) => {
      t.crawlers[0].verified--
      t.crawlers[0].unverifiable++
    },
  ]) {
    const e = details()
    mutate(e.T5)
    assert.throws(() => verifyIntegrity(e), /T5/)
  }
  const earlier = details()
  earlier.label = 'baseline'
  earlier.T5.crawlers = record.engines[0].T5.crawlers
  earlier.T5.found = record.engines[0].T5.found
  earlier.T5.identities[2].verdict = 'verified'
  verifyIntegrity(earlier)
  earlier.label = 'candidate'
  assert.throws(() => verifyIntegrity(earlier), /fixture verdict/)
})
