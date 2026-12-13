import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { LocalStore, runReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const prompt = 'Which scheduling tools support teams?'
const plan = { brand: 'Acme', domain: 'acme.example', prompts: [prompt] }
const replies = [
  'studio.ai and C+++ point to https://reader.example/acme. Try Cafe\u0301.',
  'Write to acme@vendor.example or help@acme.example. Visit https://acme.example.other.example/options. AI and C++ work offline.',
  'Café rates C++ ahead of https://docs.acme.example/pricing and AI.',
  'https://acme.example offers a small plan. ACME also supports teams.',
  'AI tracks clicks.',
]
const capture = {
  ...plan,
  competitors: ['AI', 'C++', 'Café'],
  samples: replies.length,
  capture: {
    kind: 'fixture',
    surface: 'copilot',
    context: 'Fictional English replies',
    observedAt: '2026-01-05T12:00:00Z',
    answers: replies.map((text, i) => ({
      prompt,
      sample: i + 1,
      text,
      complete: true,
    })),
  },
}

async function offline(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-mentions-'))
  let requests = 0
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    assert.equal(requests, 0)
  })
  return {
    env: {},
    now: new Date('2026-02-01T00:00:00Z'),
    store: new LocalStore(root),
    fetch: async () => {
      requests++
      throw Error('Unexpected request')
    },
  }
}

test('captured brand positions ignore unrelated hosts, addresses and symbol extensions across Node, CLI and local MCP', async (t) => {
  const ctx = await offline(t)
  const id = 'ai.prompt-run'
  const { data } = await runReport(id, capture, ctx)
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([createMcpServer(ctx).connect(a), client.connect(b)])
  t.after(() => client.close())
  const mcp = await client.callTool({
    name: 'seo_run',
    arguments: { id, params: capture },
  })
  assert.ok(!mcp.isError)
  const cli = spawnSync(
    process.execPath,
    ['dist/cli.js', 'reports', 'run', id, '--params-stdin'],
    {
      input: JSON.stringify(capture),
      encoding: 'utf8',
      env: { GWG_SEO_TELEMETRY: '0', GWG_SEO_HOME: ctx.store.root },
    },
  )
  assert.equal(cli.status, 0, cli.stderr)
  assert.deepEqual(
    JSON.parse(cli.stdout).data,
    JSON.parse(JSON.stringify(data)),
  )
  assert.deepEqual(
    JSON.parse(mcp.content[0].text).data,
    JSON.parse(cli.stdout).data,
  )
  // Positions count entities in order of first appearance, once per answer.
  const positions = data.answers.map((a) =>
    [a.brand, ...capture.competitors.map((c) => a.competitors[c])].map((m) => {
      assert.equal(m.mentioned, m.position !== null)
      assert.equal(m.cited, null)
      return m.position
    }),
  )
  assert.deepEqual(positions, [
    [null, null, null, 1],
    [null, 1, 2, null],
    [3, 4, 2, 1],
    [1, null, null, null],
    [null, 1, null, null],
  ])
  assert.equal(data.samplingStats[0].brand.mentionRate, 0.4)
  assert.equal(data.samplingStats[0].brand.citationRate, null)
})

test('saved mention shares and commercial gaps use the nine observed entity votes in five fictional answers', async (t) => {
  const ctx = await offline(t)
  const report = await runReport('ai.prompt-run', capture, ctx)
  const snapshot = await ctx.store.save(report)
  const params = { snapshot, promptValues: [{ prompt, value: 100 }] }
  const score = await runReport('ai.visibility-score', params, ctx)
  assert.deepEqual(
    score.data.scorecard[0].entities.map((e) => [
      e.name,
      e.mentions,
      e.shareOfVoice,
      e.citationRate,
    ]),
    [
      ['Acme', 2, 0.222, null],
      ['AI', 3, 0.333, null],
      ['C++', 2, 0.222, null],
      ['Café', 2, 0.222, null],
    ],
  )
  assert.equal(score.data.scorecard[0].entities[0].averagePosition, 2)
  assert.ok(score.findings.some((f) => f.code === 'share-of-voice-behind'))
  const { data } = await runReport('ai.competitor-gaps', params, ctx)
  const gaps = data.gaps
    .map((g) => [g.sample, g.competitors.map((c) => c.name)])
    .sort(([a], [b]) => a - b)
  assert.deepEqual(gaps, [
    [1, ['Café']],
    [2, ['AI', 'C++']],
    [5, ['AI']],
  ])
  const [opportunity] = data.commercial.opportunities
  assert.equal(opportunity.mentionGaps, 3)
  assert.equal(opportunity.citationGaps, null)
  assert.equal(opportunity.priorityPoints, 60)
})

function searchAnswer(text, url) {
  return Response.json({
    status: 'completed',
    output: [
      {
        type: 'web_search_call',
        action: {
          type: 'search',
          queries: ['Acme team plans'],
          sources: [{ url: 'https://acme.example/docs' }],
        },
      },
      {
        type: 'message',
        content: [
          {
            type: 'output_text',
            text,
            annotations: [
              { type: 'url_citation', url, start_index: 0, end_index: 5 },
            ],
          },
        ],
      },
    ],
  })
}

test('simulated search separates brand text, retrieved domains, query wording and provider citations', async (t) => {
  const ctx = await offline(t)
  const source = 'https://rival.example/guide'
  const judged = []
  const queue = [
    searchAnswer(
      'Rival lists https://acme.example.other.example.',
      'https://acme.example/pricing',
    ),
    searchAnswer('Rival compares https://tools.example/acme.', source),
    searchAnswer('Rival links to https://docs.acme.example/plans.', source),
    searchAnswer('Teams can use Acme.', source),
  ]
  const report = await runReport(
    'ai.prompt-run',
    {
      ...plan,
      competitors: [{ name: 'Rival', domain: 'rival.example' }],
      samples: queue.length,
      mode: 'search',
      judge: { provider: 'anthropic' },
      providers: ['openai'],
      allowPaid: true,
    },
    {
      ...ctx,
      env: { OPENAI_API_KEY: 'fictional', ANTHROPIC_API_KEY: 'fictional' },
      fetch: async (url, init) => {
        if (!url.includes('anthropic')) return queue.shift()
        judged.push(init.body)
        return Response.json({ content: [{ type: 'text', text: 'neutral' }] })
      },
    },
  )
  assert.equal(queue.length, 0)
  const [stats] = report.data.samplingStats
  assert.deepEqual(stats.queryFanOut, ['Acme team plans'])
  assert.equal(stats.brand.retrievedRate, 1)
  assert.equal(stats.brand.citationRate, 0.25)
  assert.equal(stats.brand.verifiedRate, null)
  assert.equal(stats.brand.mentionRate, 0.5)
  assert.deepEqual(
    report.data.answers.map((a) => [
      a.brand.mentioned,
      a.brand.cited,
      a.brand.position,
    ]),
    [
      [false, true, null],
      [false, false, null],
      [true, false, 2],
      [true, false, 1],
    ],
  )
  // A false name hit would dispatch an unnecessary sentiment request.
  assert.equal(judged.length, 2)
  assert.doesNotMatch(judged.join(' '), /other\.example|tools\.example/)
  assert.deepEqual(
    report.data.answers.map((a) => a.brand.sentiment?.label),
    [undefined, undefined, 'neutral', 'neutral'],
  )
  const snapshot = await ctx.store.save(report)
  const { data } = await runReport('ai.competitor-gaps', { snapshot }, ctx)
  assert.deepEqual(
    data.gaps.map((g) => g.sample),
    [2],
  )
  const [opportunity] = data.commercial.opportunities
  assert.equal(opportunity.mentionGaps, 2)
  assert.equal(opportunity.citationGaps, 3)
})
