import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parse } from 'csv-parse/sync'
import {
  briefReport,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const draw = { seed: 'preselected', size: 20 }
const id = 'ai.visibility-score'
async function example(t) {
  const folder = await mkdtemp(join(tmpdir(), 'gwg-review-'))
  const store = new LocalStore(folder)
  const calls = t.mock.method(globalThis, 'fetch', async () =>
    assert.fail('No outgoing requests'),
  )
  t.after(async () => {
    await rm(folder, { recursive: true, force: true })
    assert.equal(calls.mock.callCount(), 0)
  })
  const ctx = {
    store,
    env: { OPENAI_API_KEY: 'fixture' },
    now: new Date('2026-05-22T12:00:00Z'),
  }
  const prompt = '=Which tools support editorial review?'
  const answers = [
    'Acme\n"quoted"',
    'Alternatives',
    'Alternatives',
    'Acme',
    `${'A'.repeat(700)} Acme`,
    'Acme',
  ].map((text, i) => ({ text, prompt, sample: i + 1, complete: i !== 5 }))
  const input = {
    brand: 'Acme',
    domain: 'acme.example',
    samples: 7,
    prompts: [prompt],
    capture: {
      surface: 'copilot',
      kind: 'fixture',
      context: 'fictional',
      observedAt: '2026-05-21T12:00:00Z',
      answers,
    },
  }
  const saved = await runReport('ai.prompt-run', input, ctx)
  const snapshot = await store.save(saved)
  const score = (review = draw, more = {}) =>
    runReport(id, { snapshot, review, ...more }, ctx)
  return { snapshot, score, ctx, folder, saved }
}

test('draws include repeated wording, exclude absent and clipped attempts, and separate abstentions from disagreements', async (t) => {
  const { score } = await example(t)
  const r = await score()
  const view = r.data.review
  assert.deepEqual(view.groups, [
    { provider: 'fixture:copilot', planned: 7, eligible: 5, selected: 5 },
  ])
  assert.equal(
    view.rows.filter((row) => row.excerpt === 'Alternatives').length,
    2,
  )
  assert.equal(view.rows.filter((row) => !row.excerptComplete).length, 1)
  assert.equal(view.rows.find((row) => row.sample === 5).excerpt.length, 600)
  assert.equal(view.mentions.missing, 5)
  assert.equal(view.mentions.accuracy, null)
  assert.equal(view.citations.unmeasured, 5)
  const labels = view.rows
    .filter((row) => row.sample !== 5)
    .map(({ id, sample }) => ({
      id,
      mentioned: [true, true, null, false][sample - 1],
      cited: true,
    }))
  const result = await score({ ...draw, labels })
  const { mentions, citations } = result.data.review
  assert.deepEqual(
    [
      mentions.missing,
      mentions.abstained,
      mentions.compared,
      mentions.agreements,
      mentions.falsePositive,
      mentions.falseNegative,
      mentions.accuracy,
    ],
    [1, 1, 3, 1, 1, 1, 0.3333],
  )
  assert.equal(mentions.precision, 0.5)
  assert.equal(mentions.recall, 0.5)
  assert.equal(mentions.disagreementsById.length, 2)
  assert.equal(citations.unmeasured, 5)
  assert.equal(citations.accuracy, null)
  assert.equal(citations.compared, 0)
  assert.match(renderReport(result, 'html'), /3 compared/)
  assert.match(renderReport(result, 'markdown'), /2 disagreements/)
  const brief = briefReport(result)
  assert.equal(
    brief.evidence.find((x) => x.ref === '/data/review/mentions').value
      .compared,
    3,
  )
  assert.doesNotMatch(JSON.stringify(brief), /Alternatives|quoted/)
})

test('review sheets are blind, formula-safe, reproducible and bound to the original draw', async (t) => {
  const { score, saved, ctx } = await example(t)
  const r = await score()
  const csv = renderReport(r, 'csv')
  const rows = parse(csv, { columns: true })
  assert.equal(rows.length, 5)
  assert.ok(
    rows.every(
      (row) =>
        row.prompt.startsWith("'=") &&
        row.mentioned === '' &&
        row.cited === '' &&
        !('shareOfVoice' in row),
    ),
  )
  assert.equal(rows.find((row) => row.sample === '1').excerpt, 'Acme\n"quoted"')
  assert.equal(csv, renderReport(await score(), 'csv'))
  const again = await ctx.store.save({
    ...saved,
    data: { ...saved.data, answers: [...saved.data.answers].reverse() },
  })
  const slots = (run) => run.data.review.rows.map((a) => a.sample)
  assert.deepEqual(slots(await score(draw, { snapshot: again })), slots(r))
  const labelsCsv = `\uFEFFid,mentioned,cited\r\n${rows.map((row) => [row.id, row.sample === '5' ? '' : row.excerpt.includes('Acme') ? 'TRUE' : 'FALSE', ''].join(',')).join('\r\n')}`
  const checked = (await score({ ...draw, labelsCsv })).data.review
  assert.equal(checked.mentions.accuracy, 1)
  assert.equal(checked.mentions.abstained, 1)
  assert.equal(
    (await score({ ...draw, labelsCsv: csv })).data.review.mentions.abstained,
    5,
  )
  for (const patch of [
    { size: 3 },
    { seed: 'new' },
    { labelsCsv: `${labelsCsv}\n${rows[0].id},true,` },
    { labelsCsv: labelsCsv.replace('TRUE', 'yes') },
    { labelsCsv: labelsCsv.replace('id,', 'id,id,') },
    { labelsCsv: 'id,cited,mentioned\n"x,false,true' },
    { labels: [{ id: rows[0].id, cited: false, mentioned: true }] },
  ])
    await assert.rejects(score({ ...draw, labelsCsv, ...patch }), {
      code: 'INVALID_INPUT',
    })
  await assert.rejects(score({ ...draw, labelsCsv }, { snapshot: again }), {
    code: 'INVALID_INPUT',
  })
  await assert.rejects(
    score(draw, {
      snapshot: undefined,
      brand: 'Acme',
      allowPaid: true,
      providers: ['openai'],
    }),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(score(draw, { allowPaid: true }), {
    code: 'INVALID_INPUT',
  })
})

test('CLI and local MCP expose the same offline review and score a returned CSV', async (t) => {
  const { ctx, folder, snapshot, score } = await example(t)
  const cli = (params, format) =>
    spawnSync(
      process.execPath,
      [
        'dist/cli.js',
        'reports',
        'run',
        id,
        '--params-stdin',
        '--format',
        format,
      ],
      {
        encoding: 'utf8',
        input: JSON.stringify(params),
        env: { GWG_SEO_HOME: folder, GWG_SEO_TELEMETRY: '0' },
      },
    )
  const params = { snapshot, review: draw }
  const sheet = cli(params, 'csv')
  assert.equal(sheet.status, 0, sheet.stderr)
  const expected = await score()
  assert.equal(sheet.stdout.trimEnd(), renderReport(expected, 'csv'))
  const review = { ...draw, labelsCsv: sheet.stdout }
  const result = cli({ snapshot, review }, 'json')
  assert.equal(result.status, 0, result.stderr)
  const { data } = JSON.parse(result.stdout)
  assert.equal(data.review.mentions.abstained, 5)
  const server = createMcpServer(ctx)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'review', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const response = await client.callTool({
      name: 'seo_run',
      arguments: { id, params: { snapshot, review } },
    })
    assert.ok(!response.isError)
    assert.deepEqual(
      JSON.parse(response.content[0].text).data.review,
      data.review,
    )
  } finally {
    await client.close()
  }
})
