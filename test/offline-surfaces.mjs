import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { LocalStore, runReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

export async function offline(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-offline-'))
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

export async function acrossSurfaces(t, ctx) {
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
