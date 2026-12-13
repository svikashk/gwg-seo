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

const named = 'What are the best alternatives to Rival?'
const neutral = 'Which scheduler handles shared calendars?'
const prompts = [named, neutral]
const plan = {
  brand: 'Acme',
  domain: 'acme.example',
  competitors: [{ name: 'Rival', domain: 'rival.example' }],
  samples: 1,
}
const promptValues = prompts.map((prompt) => ({ prompt, value: 1234567 }))

async function offline(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-prompt-scope-'))
  let unexpected = 0
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    assert.equal(unexpected, 0)
  })
  return {
    store: new LocalStore(root),
    env: {},
    now: new Date('2026-02-01T00:00:00Z'),
    fetch: async () => {
      unexpected++
      throw Error('Unexpected request')
    },
  }
}

async function acrossSurfaces(t, ctx) {
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([createMcpServer(ctx).connect(a), client.connect(b)])
  t.after(() => client.close())
  return async (id, params) => {
    const report = await runReport(id, params, ctx)
    const mcp = await client.callTool({
      name: 'seo_run',
      arguments: { id, params },
    })
    assert.ok(!mcp.isError, mcp.content[0].text)
    const cli = spawnSync(
      process.execPath,
      ['dist/cli.js', 'reports', 'run', id, '--params-stdin'],
      {
        input: JSON.stringify(params),
        encoding: 'utf8',
        env: { GWG_SEO_TELEMETRY: '0', GWG_SEO_HOME: ctx.store.root },
      },
    )
    assert.equal(cli.status, 0, cli.stderr)
    const data = JSON.parse(cli.stdout).data
    assert.deepEqual(data, JSON.parse(JSON.stringify(report.data)))
    assert.deepEqual(JSON.parse(mcp.content[0].text).data, data)
    return report
  }
}

function labels(rows) {
  return rows.map(({ promptScope, namedEntities }) => [
    promptScope,
    namedEntities,
  ])
}

function shares(group) {
  return group.entities.map(({ name, mentions, shareOfVoice }) => [
    name,
    mentions,
    shareOfVoice,
  ])
}

test('captured prompt scopes and separate priority points agree across Node, CLI and local MCP', async (t) => {
  const ctx = await offline(t)
  const run = await acrossSurfaces(t, ctx)
  const report = await run('ai.prompt-run', {
    ...plan,
    prompts,
    capture: {
      kind: 'fixture',
      surface: 'chatgpt',
      context: 'Fictional English replies',
      observedAt: '2026-01-05T12:00:00Z',
      answers: prompts.map((prompt, i) => ({
        prompt,
        sample: 1,
        complete: true,
        text: ['Rival is one option.', 'Try Acme.'][i],
      })),
    },
  })
  // Rebuild missing and stale classifications from the original questions
  // on replay, leaving the stored evidence untouched.
  const imported = structuredClone(report)
  imported.data.prompts = [
    { text: named, generated: false },
    {
      text: neutral,
      generated: false,
      promptScope: 'brand',
      namedEntities: ['Acme'],
    },
  ]
  const params = { snapshot: await ctx.store.save(imported), promptValues }
  const { data: score } = await run('ai.visibility-score', params)
  const { data: gaps } = await run('ai.competitor-gaps', params)
  assert.deepEqual(
    (await ctx.store.read(params.snapshot)).data.prompts,
    imported.data.prompts,
  )
  assert.deepEqual(shares(score.scorecard[0]), [
    ['Acme', 1, 0.5],
    ['Rival', 1, 0.5],
  ])
  assert.deepEqual(labels(report.data.prompts), [
    ['competitor', ['Rival']],
    ['neutral', []],
  ])
  assert.deepEqual(score.promptBreakdown.groups, gaps.promptBreakdown.groups)
  assert.deepEqual(
    score.commercial.opportunities,
    gaps.commercial.opportunities,
  )
  const groups = score.promptBreakdown.groups
  assert.equal(groups.length, 8)
  for (const provider of ['all', 'fixture:chatgpt']) {
    const group = (scope) =>
      groups.find((g) => g.provider === provider && g.promptScope === scope)
    assert.deepEqual(shares(group('competitor')), [
      ['Acme', 0, 0],
      ['Rival', 1, 1],
    ])
    assert.deepEqual(shares(group('neutral')), [
      ['Acme', 1, 1],
      ['Rival', 0, 0],
    ])
    for (const scope of ['brand', 'both']) {
      assert.equal(group(scope).questions, 0)
      assert.deepEqual(shares(group(scope)), [
        ['Acme', 0, null],
        ['Rival', 0, null],
      ])
    }
  }
  const rows = score.commercial.opportunities
  assert.deepEqual(
    rows.map((r) => r.prompt),
    [neutral, named],
  )
  assert.deepEqual(labels(rows), [
    ['neutral', []],
    ['competitor', ['Rival']],
  ])
  assert.deepEqual(
    rows.map((r) => [r.priorityPoints, r.comparisonPoints]),
    [
      [0, null],
      [null, 1234567],
    ],
  )
})

test('cost previews label generated comparisons and preserve first appearance order without dispatch', async (t) => {
  const run = await acrossSurfaces(t, await offline(t))
  const base = {
    ...plan,
    estimateOnly: true,
    providers: ['openai'],
    mode: 'search',
  }
  const { data: generated } = await run('ai.prompt-run', {
    ...base,
    category: 'scheduling software',
  })
  const { data: explicit } = await run('ai.prompt-run', {
    ...base,
    prompts: [
      'Compare https://docs.rival.example/plans and ACME alongside Rival.',
      'Review https://acme.example/pricing',
      'Review https://reader.example/acme',
    ],
  })
  assert.equal(generated.estimatedCost.paidCalls, 5)
  assert.equal(explicit.estimatedCost.paidCalls, 3)
  assert.equal(generated.prompts.at(-1).text, named)
  assert.deepEqual(labels(generated.prompts), [
    ...Array.from({ length: 4 }, () => ['neutral', []]),
    ['competitor', ['Rival']],
  ])
  assert.deepEqual(labels(explicit.prompts), [
    ['both', ['Rival', 'Acme']],
    ['brand', ['Acme']],
    ['neutral', []],
  ])
})

test('simulated search providers get the original questions once each and no scoring data', async (t) => {
  const ctx = await offline(t)
  const requests = { openai: [], anthropic: [] }
  // Both engines rewrite the neutral question to name both products during search.
  const query = 'Acme vs Rival'
  const url = 'https://reader.example/options'
  const { data } = await runReport(
    'ai.competitor-gaps',
    {
      ...plan,
      prompts,
      promptValues,
      providers: ['openai', 'anthropic'],
      mode: 'search',
      allowPaid: true,
    },
    {
      ...ctx,
      env: { OPENAI_API_KEY: 'fixture', ANTHROPIC_API_KEY: 'fixture' },
      fetch: async (endpoint, options) => {
        const body = JSON.parse(options.body)
        switch (new URL(endpoint).hostname) {
          case 'api.openai.com':
            requests.openai.push(body)
            return Response.json({
              status: 'completed',
              output: [
                {
                  type: 'web_search_call',
                  action: {
                    type: 'search',
                    queries: [query],
                    sources: [{ url }],
                  },
                },
                {
                  type: 'message',
                  content: [{ type: 'output_text', text: 'Rival.' }],
                },
              ],
            })
          case 'api.anthropic.com':
            requests.anthropic.push(body)
            return Response.json({
              content: [
                {
                  type: 'server_tool_use',
                  name: 'web_search',
                  input: { query },
                },
                {
                  type: 'web_search_tool_result',
                  content: [{ type: 'web_search_result', url }],
                },
                { type: 'text', text: 'Acme.' },
              ],
            })
          default:
            return ctx.fetch()
        }
      },
    },
  )
  for (const [provider, bodies] of Object.entries(requests)) {
    assert.equal(bodies.length, prompts.length)
    for (const prompt of prompts) {
      const key = provider === 'openai' ? 'input' : 'messages'
      const body = bodies.find(
        (b) => (key === 'input' ? b.input : b.messages[0].content) === prompt,
      )
      assert.ok(body, `Missing original prompt for ${provider}`)
      const { [key]: question, ...rest } = body
      if (key === 'messages')
        assert.deepEqual(question, [{ role: 'user', content: prompt }])
      assert.doesNotMatch(
        JSON.stringify(rest),
        /1234567|promptValues|promptScope|namedEntities|comparisonPoints|priorityPoints|Acme|Rival|\.example|neutral|competitor/i,
      )
    }
  }
  assert.ok(data.savedSnapshot)
  const { data: replay } = await runReport(
    'ai.visibility-score',
    { snapshot: data.savedSnapshot, promptValues },
    ctx,
  )
  assert.deepEqual(
    data.commercial.opportunities,
    replay.commercial.opportunities,
  )
  for (const row of data.commercial.opportunities) {
    const value = row.provider === 'openai' ? 1234567 : 0
    assert.deepEqual(
      [row.priorityPoints, row.comparisonPoints],
      row.prompt === named ? [null, value] : [value, null],
    )
  }
  assert.deepEqual(data.promptBreakdown.groups, replay.promptBreakdown.groups)
  const groups = data.promptBreakdown.groups
  assert.equal(groups.length, 12)
  for (const scope of ['neutral', 'competitor']) {
    const group = (provider) =>
      groups.find((g) => g.provider === provider && g.promptScope === scope)
    const { questions, planned, eligible, complete, votes } = group('all')
    assert.deepEqual(
      [questions, planned, eligible, complete, votes],
      [1, 2, 2, true, 2],
    )
    assert.deepEqual(shares(group('all')), [
      ['Acme', 1, 0.5],
      ['Rival', 1, 0.5],
    ])
    assert.deepEqual(shares(group('openai')), [
      ['Acme', 0, 0],
      ['Rival', 1, 1],
    ])
    assert.deepEqual(shares(group('anthropic')), [
      ['Acme', 1, 1],
      ['Rival', 0, 0],
    ])
  }
})

test('nested brand names and hosts agree across CLI, Node and local MCP when the shorter label also appears independently', async (t) => {
  const ctx = await offline(t)
  const run = await acrossSurfaces(t, ctx)
  const texts = [
    'Acme Pro.',
    'Acme Pro followed by Acme.',
    'See https://docs.pro.acme.example/',
    'Acme also offers calendars.',
  ]
  const result = await run('ai.prompt-run', {
    ...plan,
    competitors: [{ name: 'Acme Pro', domain: 'pro.acme.example' }],
    prompts: [neutral],
    samples: texts.length,
    capture: {
      kind: 'fixture',
      surface: 'copilot',
      context: 'Fictional scheduling test',
      observedAt: '2026-01-18T00:00:00Z',
      answers: texts.map((text, i) => ({
        prompt: neutral,
        sample: i + 1,
        text,
        complete: true,
      })),
    },
  })
  assert.deepEqual(
    result.data.answers.map((a) => [
      a.brand.position,
      a.competitors['Acme Pro'].position,
    ]),
    [
      [null, 1],
      [2, 1],
      [null, 1],
      [1, null],
    ],
  )
  const params = {
    snapshot: await ctx.store.save(result),
    promptValues: [{ prompt: neutral, value: 60 }],
  }
  const score = await run('ai.visibility-score', params)
  assert.deepEqual(shares(score.data.scorecard[0]), [
    ['Acme', 2, 0.4],
    ['Acme Pro', 3, 0.6],
  ])
  const gaps = await run('ai.competitor-gaps', params)
  assert.equal(gaps.data.commercial.opportunities[0].priorityPoints, 30)
  assert.deepEqual(
    gaps.data.gaps.map((g) => g.sample),
    [1, 3],
  )
})

test('disclosed searches replay identically across Node, CLI and local MCP without changing archived counts', async (t) => {
  const ctx = await offline(t)
  const run = await acrossSurfaces(t, ctx)
  const ids = []
  for (const day of [1, 2]) {
    const r = await runReport(
      'ai.prompt-run',
      {
        ...plan,
        prompts: [neutral],
        samples: 2,
        mode: 'search',
        allowPaid: true,
        providers: ['openai'],
      },
      {
        ...ctx,
        env: { OPENAI_API_KEY: 'fixture' },
        fetch: async () =>
          Response.json({
            status: 'completed',
            output: [
              {
                type: 'web_search_call',
                action: {
                  type: 'search',
                  queries: ['team calendar', `day ${day}`],
                },
              },
              {
                type: 'message',
                content: [{ type: 'output_text', text: 'Acme.' }],
              },
            ],
          }),
      },
    )
    r.generatedAt = new Date(Date.UTC(2026, 0, day)).toISOString()
    r.data.fanOut.summary.repeatedQueries = 42
    ids.push(await ctx.store.save(r))
  }
  for (const id of [
    'ai.visibility-score',
    'ai.competitor-gaps',
    'ai.prompt-changes',
  ]) {
    const { data } = await run(id, { snapshot: ids[1] })
    assert.equal(data.fanOut.summary.repeatedQueries, 2)
    assert.deepEqual(data.fanOut.groups[0].examples[0], {
      answerIndex: 0,
      queryIndex: 0,
      answers: 2,
    })
    if (id === 'ai.prompt-changes') {
      assert.equal(data.previousFanOut.repeatedQueries, 2)
      assert.equal(data.rates[0].queryOverlap.shared, 1)
    }
  }
  for (const id of ids)
    assert.equal(
      (await ctx.store.read(id)).data.fanOut.summary.repeatedQueries,
      42,
    )
})
