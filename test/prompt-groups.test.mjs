import assert from 'node:assert/strict'
import test from 'node:test'
import { briefReport, renderReport, runReport } from '../dist/index.js'
import { classifyPrompt } from '../dist/reports/entity-mentions.js'

const neutral = 'Which scheduler handles shared calendars?'
const rival = 'What are the best alternatives to Rival?'
const both = 'Compare rival.example with Acme.'
const brand = 'Would Acme work on mobile?'
const ctx = { env: {}, now: new Date('2026-12-13'), fetch: assert.fail }
async function capture(rows, day = '02') {
  const prompts = rows.map(([prompt]) => prompt)
  const answers = rows.flatMap(([prompt, text]) =>
    text ? [{ prompt, text, complete: true, sample: 1 }] : [],
  )
  return runReport(
    'ai.prompt-run',
    {
      brand: 'Acme',
      domain: 'acme.example',
      competitors: [{ name: 'Rival', domain: 'rival.example' }],
      prompts,
      samples: 1,
      capture: {
        kind: 'fixture',
        surface: 'chatgpt',
        context: 'Fictional English',
        observedAt: `2026-12-${day}T12:00:00Z`,
        answers,
      },
    },
    ctx,
  )
}
function replay(current, earlier) {
  const saved = { 'snapshot-current': current, 'snapshot-earlier': earlier }
  const store = {
    ids: async () => Object.keys(saved),
    read: async (key) => structuredClone(saved[key]),
  }
  return (id, promptValues) =>
    runReport(
      id,
      {
        snapshot: 'snapshot-current',
        ...(promptValues ? { promptValues } : {}),
      },
      { ...ctx, store },
    )
}

test('a named rival cannot win discovery by dominating the pooled scorecard', async () => {
  const current = await capture([
    [rival, 'Rival Rival Rival.'],
    [both, 'Rival.'],
    [neutral, 'Acme.'],
    [brand, 'Rival.'],
  ])
  const params = current.data.prompts.map((p) => ({
    prompt: p.text,
    value: 100,
  }))
  const run = replay(current)
  const score = await run('ai.visibility-score', params)
  assert.deepEqual(
    score.data.scorecard[0].entities.map((e) => e.shareOfVoice),
    [0.25, 0.75],
  )
  const groups = score.data.promptBreakdown.groups.slice(0, 4)
  assert.deepEqual(
    groups.map((g) => [
      g.promptScope,
      g.eligible,
      g.votes,
      g.entities[0].shareOfVoice,
    ]),
    [
      ['neutral', 1, 1, 1],
      ['brand', 1, 1, 0],
      ['competitor', 1, 1, 0],
      ['both', 1, 1, 0],
    ],
  )
  assert.deepEqual(score.findings, [])
  const gaps = await run('ai.competitor-gaps', params)
  assert.deepEqual(gaps.findings, [])
  assert.equal(gaps.data.gaps.length, 3)
  assert.ok(
    gaps.data.gaps.every((g) => g.complete && g.promptScope !== 'neutral'),
  )
  assert.deepEqual(
    gaps.data.commercial.opportunities.map((o) => [
      o.priorityPoints,
      o.comparisonPoints,
    ]),
    [
      [0, null],
      [null, 100],
      [null, 100],
      [null, 100],
    ],
  )
  assert.match(renderReport(score, 'csv'), /neutralShareOfVoice/)
  assert.match(renderReport(current, 'csv'), /promptScope/)
  assert.match(renderReport(gaps, 'csv'), /comparisonPoints/)
  for (const format of ['html', 'markdown'])
    assert.match(
      renderReport(gaps, format),
      /Neutral questions omit tracked names/,
    )
  const brief = briefReport(score)
  assert.ok(
    brief.evidence.some(
      (e) => e.ref === '/data/promptBreakdown/groups/0' && e.value.votes === 1,
    ),
  )
  assert.ok(
    brief.evidence.some(
      (e) =>
        e.ref === '/data/commercial/opportunities/1' &&
        e.value.comparisonPoints === 100,
    ),
  )
})

test('zero mentions, missing questions and missing weights retain distinct meanings', async () => {
  const rows = [
    [rival, 'Rival.'],
    [neutral, 'Any local calendar works.'],
    [brand, null],
  ]
  const current = await capture(rows)
  const run = replay(current)
  const score = await run('ai.visibility-score', [
    { prompt: neutral, value: 0 },
  ])
  const [n, b, , bothGroup] = score.data.promptBreakdown.groups
  assert.deepEqual(
    [n.complete, n.entities[0].mentionRate, n.entities[0].shareOfVoice],
    [true, 0, null],
  )
  assert.deepEqual(
    [b.planned, b.missing, b.complete, b.entities[0].mentionRate],
    [1, 1, false, null],
  )
  assert.deepEqual(
    [bothGroup.planned, bothGroup.missing, bothGroup.complete],
    [0, 0, false],
  )
  assert.deepEqual(
    score.data.commercial.opportunities.map((o) => [
      o.priorityPoints,
      o.comparisonPoints,
    ]),
    [
      [0, null],
      [null, null],
      [null, null],
    ],
  )
  const named = await replay(await capture([rows[0]]))('ai.visibility-score')
  assert.equal(named.data.promptBreakdown.groups[0].planned, 0)
  assert.deepEqual(named.findings, [])
  assert.match(JSON.stringify(named.coverage), /No neutral questions/)
})

test('incomplete neutral coverage withholds a lead but preserves complete pair evidence', async () => {
  const run = replay(
    await capture([
      [neutral, 'Rival.'],
      ['Which scheduler has a free trial?', null],
      [both, 'Acme and Rival.'],
    ]),
  )
  const score = await run('ai.visibility-score', [
    { prompt: neutral, value: 4 },
  ])
  const group = score.data.promptBreakdown.groups[0]
  assert.deepEqual(
    [group.planned, group.missing, group.entities[1].shareOfVoice],
    [2, 1, null],
  )
  assert.deepEqual(score.findings, [])
  assert.equal(score.data.commercial.opportunities[0].priorityPoints, 4)
  const gaps = await run('ai.competitor-gaps')
  assert.equal(gaps.findings.length, 1)
  assert.equal(gaps.findings[0].code, 'geo-gap')
})

test('a named mention loss stays in historical comparisons without a discovery alert', async () => {
  const before = await capture(
    [
      [rival, 'Try Acme.'],
      [neutral, 'Acme.'],
    ],
    '01',
  )
  const after = await capture([
    [rival, 'Try Rival.'],
    [neutral, 'Acme.'],
  ])
  const report = await replay(after, before)('ai.prompt-changes')
  assert.equal(report.data.changes.brandMentionLost.length, 1)
  assert.equal(
    report.data.rates.find((r) => r.prompt === rival).promptScope,
    'competitor',
  )
  assert.deepEqual(report.findings, [])
})

test('question labels use exact normalized words and configured hosts outside email and path text', () => {
  const classify = (text) =>
    classifyPrompt(text, { name: 'Café', domain: 'coffee.example' }, [
      { name: 'C++', domain: 'compiler.example' },
    ])
  assert.deepEqual(classify('Compare C++ with Cafe\u0301.'), {
    promptScope: 'both',
    namedEntities: ['C++', 'Café'],
  })
  assert.equal(
    classify('Try https://docs.coffee.example/faq').promptScope,
    'brand',
  )
  assert.equal(
    classify(
      'Visit https://other.example/compiler.example or email hello@coffee.example',
    ).promptScope,
    'neutral',
  )
})
