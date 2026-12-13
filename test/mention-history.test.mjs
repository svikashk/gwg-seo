import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from 'csv-parse/sync'
import { briefReport, renderReport, runReport } from '../dist/index.js'
import {
  MENTION_RULE,
  mentionIndex,
  textHosts,
} from '../dist/reports/entity-mentions.js'

const entity = { name: 'Acme', domain: 'acme.example' }
const prompt = 'Compare scheduling options'
const options = {
  brand: entity.name,
  domain: entity.domain,
  competitors: ['Rival'],
  prompts: [prompt],
}
const offline = {
  now: new Date('2026-12-13'),
  env: {},
  fetch: async () => assert.fail('unexpected request'),
}
const current = 'snapshot-current'
const prior = 'snapshot-prior'
const inspect = (a, b, more = {}) => {
  const saved = { [current]: b, [prior]: a, ...more }
  const store = {
    ids: async () => Object.keys(saved),
    read: async (key) => saved[key],
  }
  return (id, snapshot = current) =>
    runReport(
      id,
      id === 'reporting.share-of-voice'
        ? {
            domain: entity.domain,
            groups: [{ name: 'Buyers', prompts: [prompt] }],
          }
        : { snapshot },
      { ...offline, store },
    )
}

async function run(day, text, owner = false) {
  const r = await runReport(
    'ai.prompt-run',
    { ...options, mode: 'search', providers: ['openai'], allowPaid: true },
    {
      env: { OPENAI_API_KEY: 'fixture' },
      fetch: async () =>
        Response.json({
          status: 'completed',
          output: [
            {
              type: 'web_search_call',
              action: { type: 'search', queries: ['Acme'] },
            },
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text,
                  annotations: [
                    {
                      type: 'url_citation',
                      url: owner
                        ? 'https://acme.example/'
                        : 'https://vendor.example/study',
                      start_index: 0,
                      end_index: 2,
                    },
                  ],
                },
              ],
            },
          ],
        }),
    },
  )
  assert.equal(r.data.answers.length, 1)
  r.generatedAt = `${day}T10:00:00Z`
  return r
}
function legacy(r) {
  delete r.data.mentionRule
  const a = r.data.answers[0]
  delete a.brand.matchedBy
  delete a.competitors.Rival.matchedBy
  Object.assign(a.brand, {
    mentioned: true,
    position: 1,
    sentiment: { label: 'positive', method: 'model-judged', judge: 'fixture' },
  })
  a.competitors.Rival.position = 2
  r.data.samplingStats[0].brand.mentions = 1
  r.data.samplingStats[0].brand.mentionRate = 1
  return r
}

test('visible link labels count while nested URL parameters, credentials and other hosts stay out of text evidence', () => {
  for (const text of [
    'https://vendor.example/blog/Why_(Acme)_Failed',
    'https://vendor.example/?key[acme.example]=1',
    'https://vendor.example/?x=https://acme.example/',
    'https://vendor.example/Acme',
    'vendor.example/Acme#Acme',
    '/Acme',
    'help@acme.example',
    'https://acme.example!x@rival.example/',
    'https://user:pass@acme.example/',
    'https://acme.example.attacker.example',
    'https://cdn.acme.other.example/',
    'Acme_2',
    'éAcme',
    'Acme\u0301',
  ]) {
    assert.equal(mentionIndex(text, entity), -1, text)
    assert.ok(!textHosts(text).includes(entity.domain), text)
  }
  assert.deepEqual(
    textHosts(
      '[Acme](https://vendor.example/?key[acme.example]=1) and email@private.example',
    ),
    ['vendor.example'],
  )
  for (const text of [
    '[Acme](https://vendor.example)',
    '|Acme|https://vendor.example|',
    'Source:https://docs.acme.example/team',
    'https://acme.example./path',
    '(https://www.acme.example:443)',
    'Acme’s product',
    'docs.acme.example',
  ])
    assert.ok(mentionIndex(text, entity) >= 0, text)
  assert.equal(
    mentionIndex('North\t\n Quay', { name: 'North Quay', domain: '' }),
    0,
  )
  assert.equal(mentionIndex('AI\u200dteam', { name: 'AI', domain: '' }), -1)
})

test('equivalent brand identities are rejected before any collection or estimation', async () => {
  for (const names of [
    ['Café', 'CAFE\u0301'],
    ['North \tQuay', 'North Quay'],
  ]) {
    const plan = { ...options, brand: names[0], competitors: [names[1]] }
    for (const extra of [
      { providers: ['openai'], estimateOnly: true },
      {
        capture: {
          surface: 'gemini',
          kind: 'fixture',
          observedAt: '2026-01-01T00:00:00Z',
          context: 'fictional',
          answers: [{ prompt, sample: 1, complete: true, text: 'test' }],
        },
      },
    ])
      await assert.rejects(
        runReport('ai.prompt-run', { ...plan, ...extra }, offline),
        { code: 'INVALID_INPUT' },
      )
  }
})

test('digest-checked saved answers refresh labels and positions without changing the original snapshot', async () => {
  const text = 'https://other.example/Acme Rival works.'
  const a = legacy(await run('2026-11-30', text))
  const b = await run('2026-12-07', text)
  const original = structuredClone(a)
  const read = inspect(a, b)
  const score = await read('ai.visibility-score', prior)
  assert.equal(score.data.mentionRule, MENTION_RULE)
  assert.deepEqual(
    score.data.scorecard[0].entities.map((e) => [
      e.mentions,
      e.averagePosition,
    ]),
    [
      [0, null],
      [1, 1],
    ],
  )
  assert.match(score.coverage.reasons.join(' '), /Recomputed text mentions/)
  const changes = await read('ai.prompt-changes')
  assert.equal(changes.data.previousMentionRule, MENTION_RULE)
  assert.equal(changes.data.rates[0].mentionRate.delta, 0)
  assert.deepEqual(changes.data.changes.brandMentionLost, [])
  const old = await read('ai.prompt-changes', prior)
  assert.equal(old.data.answers[0].brand.sentiment, undefined)
  assert.equal(old.data.samplingStats[0].brand.mentionRate, 0)
  const gaps = await read('ai.competitor-gaps', prior)
  assert.equal(gaps.data.gaps.length, 1)
  const weeks = await read('reporting.share-of-voice')
  assert.deepEqual(
    weeks.data.groups[0].points.map((p) => p.mentionRate),
    [0, 0],
  )
  assert.deepEqual(weeks.findings, [])
  assert.deepEqual(a, original)
})

test('a clipped legacy answer blocks mention losses but leaves a matched provider citation comparison measurable', async () => {
  const a = legacy(
    await run(
      '2026-11-30',
      `https://rival.example/Acme Rival. ${'x'.repeat(700)}`,
      true,
    ),
  )
  const b = await run('2026-12-07', 'Rival works.')
  const read = inspect(a, b)
  const score = await read('ai.visibility-score', prior)
  assert.equal(score.data.mentionRule, 'legacy')
  assert.equal(score.data.scorecard[0].entities[0].nameMentions, null)
  assert.match(score.coverage.reasons.join(' '), /Legacy mention/)
  const changes = await read('ai.prompt-changes')
  assert.equal(changes.data.previousMentionRule, 'legacy')
  const [rate] = changes.data.rates
  assert.equal(rate.samplesComparable, true)
  assert.equal(rate.comparable, false)
  assert.equal(rate.mentionRate.delta, null)
  assert.equal(rate.meanPosition.delta, null)
  assert.equal(rate.competitorMentionRate.Rival.delta, null)
  assert.equal(rate.citationRate.delta, -1)
  assert.deepEqual(changes.data.changes.brandMentionLost, [])
  assert.equal(changes.data.changes.brandCitationLost.length, 1)
  assert.deepEqual(changes.findings, [])
  const points = (await read('reporting.share-of-voice')).data.groups[0].points
  assert.equal(points[1].comparableToPrevious, false)
  const mixed = await inspect(a, b, {
    'snapshot-legacy': { ...a, generatedAt: '2026-12-08T00:00:00Z' },
  })('reporting.share-of-voice')
  const point = mixed.data.groups[0].points.at(-1)
  assert.equal(point.mentionRule, 'mixed')
  assert.equal(point.mentionRate, null)
  assert.equal(point.citationRate, 0.5)
  assert.equal(point.aiScore, null)
  assert.deepEqual(mixed.findings, [])
  const csv = parse(renderReport(changes, 'csv'), { columns: true })
  assert.equal(csv[0].mentionChange, '')
  assert.equal(csv[0].citationChange, '-1')
  assert.equal(csv[0].previousMentionRule, 'legacy')
})

test('scorecard, brief and exports distinguish domain-only appearances from named answers and preserve one vote', async () => {
  const texts = [
    'Acme supports teams.',
    'https://docs.acme.example/plan?x=private-value',
    'Acme at https://acme.example/',
    'https://vendor.example/acme',
  ]
  const r = await runReport(
    'ai.prompt-run',
    {
      ...options,
      samples: 4,
      capture: {
        kind: 'fixture',
        surface: 'claude',
        context: 'English fictional',
        observedAt: '2026-01-01T00:00:00Z',
        answers: texts.map((text, i) => ({
          text,
          sample: i + 1,
          complete: true,
          prompt,
        })),
      },
    },
    offline,
  )
  const expected = ['name', 'domain', 'both', null]
  assert.deepEqual(
    r.data.answers.map((a) => a.brand.matchedBy),
    expected,
  )
  const rows = parse(renderReport(r, 'csv'), { columns: true })
  assert.deepEqual(
    rows.map((row) => row.matchedBy),
    ['name', 'domain', 'both', ''],
  )
  assert.doesNotMatch(renderReport(r, 'csv'), /private-value/)
  const score = await inspect(r, r)('ai.visibility-score')
  const first = score.data.scorecard[0].entities[0]
  assert.deepEqual(
    [
      first.nameMentions,
      first.domainOnlyMentions,
      first.mentions,
      first.mentionRate,
      first.citations,
    ],
    [2, 1, 3, 0.75, null],
  )
  const ref = briefReport(score).evidence.find(
    (e) => e.ref === '/data/scorecard/0/entities/0',
  )
  assert.deepEqual(ref.value, first)
  for (const format of ['html', 'markdown', 'csv'])
    assert.match(renderReport(score, format), /domainOnlyMentions/)
  assert.doesNotMatch(renderReport(score, 'csv'), /private-value/)
})
