import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const exec = promisify(execFile),
  root = dirname(dirname(fileURLToPath(import.meta.url)))
const fromRegistry = process.argv.includes('--registry')
assert(
  process.argv.slice(2).every((arg) => arg === '--registry'),
  'Unknown option',
)
const temp = await mkdtemp(join(tmpdir(), 'gwg-install-')),
  consumer = join(temp, 'consumer')
const env = {
  ...process.env,
  GWG_SEO_HOME: join(temp, 'data'),
  GWG_GOOGLE_ACCESS_TOKEN: '',
  GOOGLE_APPLICATION_CREDENTIALS: '',
  GWG_SEO_TELEMETRY: '0',
}
const run = (command, args, cwd = root) =>
  exec(command, args, { cwd, env, maxBuffer: 4_000_000, timeout: 180000 })
try {
  await run('npm', ['run', 'build'])
  const packed = JSON.parse(
    (
      await run('npm', [
        'pack',
        '--ignore-scripts',
        '--json',
        '--pack-destination',
        temp,
      ])
    ).stdout,
  )[0]
  const registrySpec = `${packed.name}@${packed.version}`
  if (fromRegistry) {
    const integrity = JSON.parse(
      (
        await run('npm', [
          'view',
          registrySpec,
          'dist.integrity',
          '--json',
          '--registry=https://registry.npmjs.org',
        ])
      ).stdout,
    )
    const registryDirectory = join(temp, 'registry')
    await mkdir(registryDirectory)
    const downloaded = JSON.parse(
      (
        await run('npm', [
          'pack',
          registrySpec,
          '--ignore-scripts',
          '--json',
          '--pack-destination',
          registryDirectory,
          '--registry=https://registry.npmjs.org',
        ])
      ).stdout,
    )[0]
    assert.equal(
      downloaded.integrity,
      integrity,
      'Downloaded registry integrity mismatch',
    )
    // Node versions can produce different gzip bytes for the same tar contents.
    assert(
      gunzipSync(
        await readFile(join(registryDirectory, downloaded.filename)),
      ).equals(gunzipSync(await readFile(join(temp, packed.filename)))),
      'Published files differ from this checkout',
    )
    try {
      const manifest = JSON.parse(
        await readFile(join(root, 'release', `${packed.version}.json`), 'utf8'),
      )
      assert.equal(
        integrity,
        manifest.integrity,
        'Published archive differs from the prepared release',
      )
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  const names = packed.files.map((f) => f.path)
  for (const path of names)
    assert(
      /^(dist\/|docs\/(?:[a-z0-9-]+\.md|(?:large-crawl-benchmark|benchmark-results|captured-answers|rollout-sample)\.json)$|skills\/[a-z-]+\/SKILL\.md$|package\.json$|README\.md$|PRIVACY\.md$|RELEASING\.md$|LICENSE$)/.test(
        path,
      ),
      `Unexpected package file: ${path}`,
    )
  for (const path of [
    'dist/index.js',
    'dist/index.d.ts',
    'dist/cli.js',
    'dist/mcp.js',
    'docs/manual-answers.md',
    'docs/mcp-evidence.md',
    'docs/scheduled-evidence.md',
    'docs/report-exports.md',
    'docs/captured-answers.json',
    'docs/rollout-sample.json',
    'skills/seo-aeo-toolkit/SKILL.md',
    'LICENSE',
    'README.md',
    'PRIVACY.md',
  ])
    assert(names.includes(path), `Missing package file: ${path}`)
  await mkdir(consumer)
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify({
      name: 'gwg-install-consumer',
      private: true,
      type: 'module',
    }),
  )
  const started = performance.now()
  await run(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      fromRegistry ? registrySpec : join(temp, packed.filename),
      '--registry=https://registry.npmjs.org',
    ],
    consumer,
  )
  const cli = join(
    consumer,
    'node_modules',
    '@getwickedgrowth',
    'seo',
    'dist',
    'cli.js',
  )
  const version = JSON.parse(
    await readFile(join(root, 'package.json'), 'utf8'),
  ).version
  assert.equal(
    (await run(process.execPath, [cli, '--version'], consumer)).stdout.trim(),
    version,
  )
  for (const bin of ['gwg-seo'])
    assert.equal(
      (
        await run('npm', ['exec', '--no', '--', bin, '--version'], consumer)
      ).stdout.trim(),
      version,
    )
  assert.match(
    (await run(process.execPath, [cli, '--help'], consumer)).stdout,
    /reports list/,
  )
  const exercise = await readFile(
    join(dirname(cli), '../docs/captured-answers.json'),
    'utf8',
  )
  assert.equal(JSON.parse(exercise).capture.kind, 'fixture')
  const demo = exec(
    process.execPath,
    [cli, 'reports', 'run', 'ai.prompt-run', '--params-stdin', '--save'],
    { cwd: consumer, env, timeout: 30000 },
  )
  demo.child.stdin.end(exercise)
  const demoOutput = await demo
  const full = JSON.parse(demoOutput.stdout)
  const sample = full.data
  const startupMs = Math.ceil(performance.now() - started)
  const saved = exec(
    process.execPath,
    [cli, 'reports', 'run', 'search.update-impact', '--params-stdin'],
    { cwd: consumer, env, timeout: 30000 },
  )
  saved.child.stdin.end(
    await readFile(join(dirname(cli), '../docs/rollout-sample.json'), 'utf8'),
  )
  const rollout = JSON.parse((await saved).stdout).data
  assert.equal(rollout.source, 'daily-sample')
  assert.equal(rollout.windowComparison.delta.clicks, -30)
  assert.deepEqual(
    rollout.calendar.overlaps.map((r) => [r.before, r.rollout, r.after]),
    [[1, 3, 2]],
  )
  console.log(
    'Offline rollout verified from packaged inputs with no Google credentials.',
  )
  console.log(
    'Local archive installation through first offline report in ' +
      startupMs +
      ' ms, including CLI checks. Cache and environment affect this time.',
  )
  assert.ok(startupMs < 300000)
  const id = demoOutput.stderr.match(/Saved (snapshot-[a-z0-9-]+)/)?.[1]
  assert.ok(id)
  const show = async (...args) =>
    (
      await run(
        process.execPath,
        [cli, 'snapshots', 'show', id, ...args],
        consumer,
      )
    ).stdout
  const brief = JSON.parse(await show('--view', 'brief'))
  assert.equal(brief.coverage.status, full.coverage.status)
  assert.equal(brief.view, 'brief')
  assert.match(
    await show('--format', 'evidence-csv'),
    /\/data\/samplingStats\/0\/brand\/citationRate,null,/,
  )
  assert.match(await show('--format', 'html'), /Acquired evidence/)
  assert.match(await show('--format', 'markdown'), /## Full report/)
  assert.deepEqual(JSON.parse(await show()), full)
  const discovery = JSON.parse(
    (
      await run(
        process.execPath,
        [
          cli,
          'reports',
          'list',
          '--view',
          'brief',
          '--query',
          'GA4 analytics.conversions',
        ],
        consumer,
      )
    ).stdout,
  )
  assert.equal(discovery.length, 1)
  assert.equal(discovery[0].id, 'analytics.conversions')
  assert.equal(sample.samplingStats[0].brand.mentionRate, 0.5)
  assert.equal(sample.samplingStats[0].brand.citationRate, null)
  const config = JSON.parse(
    (await run(process.execPath, [cli, 'mcp', 'config'], consumer)).stdout,
  )
  assert.equal(
    await realpath(config.mcpServers['gwg-seo'].args[0]),
    await realpath(cli),
  )
  await run(
    process.execPath,
    [cli, 'skill', 'install', '--to', join(temp, 'agent-skills')],
    consumer,
  )
  // Traverse the installed skill, including links between guides, outside
  // the source checkout. Only read package-local Markdown filenames.
  const skillDir = join(temp, 'agent-skills', 'seo-aeo-toolkit')
  const skillText = await readFile(join(skillDir, 'SKILL.md'), 'utf8')
  const guides = new Set(
    Array.from(
      skillText.matchAll(/\bdocs\/([a-z0-9-]+\.md)\b/g),
      (match) => match[1],
    ),
  )
  assert.ok(
    guides.has('project-safety.md') && guides.has('competitive-research.md'),
  )
  for (const guide of guides) {
    const content = await readFile(join(skillDir, 'docs', guide), 'utf8')
    assert.equal(
      content,
      await readFile(join(dirname(cli), '../docs', guide), 'utf8'),
    )
    for (const [, href] of content.matchAll(/\]\(([^)]+)\)/g)) {
      if (/^(?:https?:\/\/|#)/.test(href)) continue
      const [name] = href.split('#')
      assert.match(name, /^[a-z0-9-]+\.md$/)
      guides.add(name)
    }
  }
  await run(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      "const m=await import('@getwickedgrowth/seo'); if(m.listReports().length < 74) throw Error('catalog'); const s=await import('@getwickedgrowth/seo/mcp'); await s.createMcpServer().close();",
    ],
    consumer,
  )
  await writeFile(
    join(consumer, 'consumer.ts'),
    "import { analyzeAiFeatures, runReport, type Report, type ExportFormat, renderReport, briefReport, discoverReports } from '@getwickedgrowth/seo'; import { createMcpServer } from '@getwickedgrowth/seo/mcp'; const result: Promise<Report> = runReport('page.audit', {url:'https://example.com/'}); const format: ExportFormat = 'evidence-csv'; result.then(r => [renderReport(r,format),briefReport(r),discoverReports({query:'audit'})]); void createMcpServer; const pages = analyzeAiFeatures({ai:[],exportPages:true}).pageEvidence; void pages;\n",
  )
  await run(
    process.execPath,
    [
      join(root, 'node_modules/typescript/bin/tsc'),
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--module',
      'NodeNext',
      '--target',
      'ES2023',
      join(consumer, 'consumer.ts'),
    ],
    consumer,
  )
  const client = new Client({
    name: 'packaged-install-check',
    version: '1.0.0',
  })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', 'serve'],
    cwd: consumer,
    env,
    stderr: 'pipe',
  })
  try {
    await client.connect(transport)
    assert.equal((await client.listTools()).tools.length, 3)
    const uri = 'gwg-seo://help/implementation'
    assert.ok(
      (await client.listResources()).resources.some((r) => r.uri === uri),
    )
    assert.ok(
      (await client.readResource({ uri })).contents[0].text.endsWith(
        'https://www.getwickedgrowth.com/work-with-me/',
      ),
    )
    const status = JSON.parse(
      (
        await run(
          process.execPath,
          [cli, 'project', 'status', 'unknown'],
          consumer,
        )
      ).stdout,
    )
    assert.equal(status.data.mode, 'local')
    assert.equal(status.data.setup.project, 'missing')
    assert.doesNotMatch(skillText, /work-with-me|help\/implementation/)
    const reply = await client.callTool({
      name: 'seo_reports',
      arguments: { view: 'brief', query: 'GA4 analytics.conversions' },
    })
    assert.deepEqual(JSON.parse(reply.content[0].text), discovery)
    const compact = await client.callTool({
      name: 'seo_run',
      arguments: {
        id: 'ai.prompt-run',
        view: 'brief',
        params: JSON.parse(exercise),
      },
    })
    assert.ok(!compact.isError)
    const result = JSON.parse(compact.content[0].text)
    assert.equal(result.view, 'brief')
    assert.equal(result.id, full.id)
    assert.equal(result.coverage.status, full.coverage.status)
  } finally {
    await client.close()
  }
  console.log(
    `${fromRegistry ? 'Registry' : 'Packed'} install verified: ${packed.filename}; CLI, library, TypeScript, MCP, and skill work outside the checkout.`,
  )
} finally {
  await rm(temp, { recursive: true, force: true })
}
