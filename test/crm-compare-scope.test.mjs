import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  checkRegression,
  compareReports,
  LocalStore,
  report,
  runReport,
} from '../dist/index.js'

const project = 'courses'
const origin = 'https://course.example'
const organic = 'crm.organic-pipeline'
const ai = 'crm.ai-referral-pipeline'
const mismatch = { code: 'SCOPE_MISMATCH' }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-crm-diff-'))
  const store = new LocalStore(root)
  const network = t.mock.method(globalThis, 'fetch', async () =>
    assert.fail('Unexpected provider read'),
  )
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    assert.equal(network.mock.callCount(), 0)
  })
  await store.putProject({ name: project, url: origin })
  const ctx = { store, env: {}, now: new Date('2026-12-13T00:00:00Z') }
  const set = (industries) =>
    runReport(
      'project.profile',
      {
        project,
        action: 'set',
        customerFit: { qualifiedStage: 'sql', industries },
      },
      ctx,
    )
  await set(['software'])
  const saved = async (
    id = organic,
    month = '11',
    overrides = {},
    hosts = [origin],
  ) => {
    const contacts = hosts.map((host, i) => ({
      id: `c${i}`,
      landingPage: `${host}/guide/`,
      createdAt: `2026-${month}-04T12:00:00Z`,
      source: id === organic ? 'ORGANIC_SEARCH' : 'AI_REFERRALS',
      industry: 'Software',
      stage: 'sql',
      dealIds: [`d${i}`],
    }))
    const deals = contacts.map((_, i) => ({
      id: `d${i}`,
      currency: 'USD',
      status: 'won',
      amount: 1000,
    }))
    const result = await runReport(
      id,
      {
        startDate: `2026-${month}-01`,
        endDate: `2026-${month}-28`,
        organicOnly: id === organic,
        offline: { complete: true, contacts, deals },
        customerFitProject: project,
        ...overrides,
      },
      ctx,
    )
    return store.read(await store.save(result))
  }
  return { set, saved }
}
test('same-length CRM snapshots preserve an explicit local project without claiming an account match', async (t) => {
  const { saved, set } = await fixture(t)
  for (const id of [organic, ai]) {
    await set(['Software'])
    const before = await saved(id, '10')
    const after = await saved(id)
    assert.equal(before.data.project, project)
    assert.equal(before.data.origin, origin)
    const compared = compareReports(before, after)
    assert.match(compared.note, /account identity/)
    assert.match(compared.note, /saved project/)
    assert.equal(checkRegression(before, after).exitCode, 0)
    await set(['retail'])
    const changed = await saved(id)
    assert.throws(() => compareReports(before, changed), mismatch)
    assert.throws(() => checkRegression(before, changed), mismatch)
  }
})

test('unbound CRM diffs match complete host sets and report methods but cannot pass an explicit target gate', async (t) => {
  const { saved } = await fixture(t)
  for (const id of [organic, ai]) {
    const unbound = { customerFitProject: undefined }
    const hosts = [origin, 'https://another.example']
    const before = await saved(id, '10', unbound, hosts)
    const after = await saved(id, '11', unbound, [...hosts].reverse())
    assert.match(compareReports(before, after).note, /No saved project/)
    assert.throws(() => checkRegression(before, after), mismatch)
    const different = await saved(id, '11', unbound, [origin])
    assert.throws(() => compareReports(before, different), mismatch)
    const rawFit = await saved(id, '10', {
      ...unbound,
      icpIndustries: ['software'],
      qualifiedStage: 'sql',
    })
    assert.match(compareReports(rawFit, rawFit).note, /No saved project/)
    assert.throws(() => checkRegression(rawFit, rawFit), mismatch)
    assert.throws(() => compareReports(rawFit, different), mismatch)
    assert.throws(() => compareReports(rawFit, after), mismatch)
    const explicit = await saved(id)
    assert.throws(() => compareReports(rawFit, explicit), mismatch)
  }
})

test('CRM scope guards reject changed methods and malformed or legacy scope even when both snapshots are identically incomplete', async (t) => {
  const { saved } = await fixture(t)
  const before = await saved()
  for (const edit of [
    (d) => (d.scope = 'all-sources'),
    (d) => (d.project = 'another'),
    (d) => (d.origin = 'http://course.example'),
    (d) => (d.provider = 'hubspot'),
    (d) => (d.window.startDate = '2026-11-02'),
    (d) => (d.attribution = 'last-contact'),
    (d) => (d.currency = 'INR'),
    (d) => (d.customerFit.fingerprint = '0'.repeat(64)),
    (d) => d.customerFit.industryCount++,
    (d) => (d.qualifiedStage = d.customerFit.qualifiedStage = 'lead'),
  ]) {
    const after = structuredClone(before)
    edit(after.data)
    assert.throws(() => compareReports(before, after), mismatch, String(edit))
  }
  for (const edit of [
    (d) => delete d.customerFit,
    (d) => delete d.project,
    (d) => delete d.origin,
    (d) => delete d.provider,
    (d) => delete d.currency,
    (d) => delete d.totals.qualifiedIcpUnknown,
    (d) => delete d.landingPages[0].icpMatches,
    (d) => delete d.bySource[0].qualifiedIcp,
    (d) => (d.origin = 'https://user:secret@course.example'),
    (d) => (d.origin = 'https://another.example'),
    (d) => (d.scope = 'ai-signals'),
    (d) => (d.qualifiedStage = 'customer'),
    (d) => (d.evidence.incompleteContacts = true),
    (d) => (d.evidence.incompleteAmounts = true),
    (d) => (d.evidence.unknownLandingPages = 1),
    (d) => (d.bySource[0].source = 'PAID_SEARCH'),
    (d) => d.bySource[0].contacts++,
    (d) => d.landingPagesTotal++,
    (d) => (d.landingPages[0].host = 'course.example?token=q'),
    (d) => (d.landingPages[0].host = null),
    (d) => (d.window.endDate = '2026-11-31'),
    (d) => (d.window.endDate = '2026-10-01'),
  ]) {
    const broken = structuredClone(before)
    edit(broken.data)
    assert.throws(() => compareReports(broken, broken), mismatch, String(edit))
    assert.throws(() => checkRegression(broken, broken), mismatch, String(edit))
  }
})
test('non-CRM snapshots without a target retain their descriptive diff and the original explicit gate', () => {
  const a = report('page.audit', {})
  assert.deepEqual(compareReports(a, a).added, [])
  assert.throws(() => checkRegression(a, a), mismatch)
})
