import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { describeReport, listReports } from '../dist/index.js'
import {
  allSkills,
  JOBS,
  MAIN_SKILL,
  SHARED,
} from '../scripts/build-skills.mjs'
import { REPORTS, skillName } from '../scripts/report-skills.mjs'
import { TASKS } from '../scripts/task-skills.mjs'

const reports = new Map(listReports().map((report) => [report.id, report]))
const skillText = (name) =>
  readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8')

test('every report belongs to exactly one wide skill', () => {
  const placed = [
    ...SHARED,
    ...Object.values(JOBS).flatMap(([, , rows]) => rows.map(([, id]) => id)),
  ]
  assert.deepEqual(placed.toSorted(), [...reports.keys()].toSorted())
  for (const id of SHARED) assert.ok(skillText(MAIN_SKILL).includes(id))
})

test('skill files match their source and the skills.sh format', () => {
  const folders = readdirSync(new URL('../skills/', import.meta.url))
  const skills = allSkills(reports)
  assert.equal(
    skills.size,
    Object.keys(JOBS).length + Object.keys(TASKS).length + reports.size,
    'two skills share a name',
  )
  assert.deepEqual(
    folders.toSorted(),
    [MAIN_SKILL, ...skills.keys()].toSorted(),
  )
  const descriptions = new Set()
  for (const [name, text] of skills) {
    const description = JSON.parse(text.match(/^description: (.*)$/m)[1])
    assert.match(name, /^[a-z]+(-[a-z]+)*$/)
    assert.ok(description.length <= 1024, `${name} description is too long`)
    assert.ok(!descriptions.has(description), `${name} repeats a description`)
    descriptions.add(description)
    assert.equal(skillText(name), text, `${name} is out of date`)
  }
})

test('every report has its own skill, guidance and a valid example', () => {
  assert.deepEqual(
    Object.keys(REPORTS).toSorted(),
    [...reports.keys()].toSorted(),
  )
  const methods = Object.values(REPORTS).map(({ method }) => method)
  assert.equal(new Set(methods).size, methods.length)
  const ajv = new Ajv2020({ strict: false, validateFormats: false })
  for (const [id, { method, params }] of Object.entries(REPORTS)) {
    assert.ok(method.length > 150, `${id} needs guidance`)
    const valid = ajv.compile(describeReport(id).inputSchema)
    assert.ok(valid(params), `${id}: ${ajv.errorsText(valid.errors)}`)
    assert.notEqual(params.allowPaid, true, `${id} must not approve spending`)
    assert.ok(skillText(skillName(id)).includes(`reports run ${id} `), id)
  }
})

test('narrow skills are distinct tasks with a wider skill to fall back on', () => {
  const sets = Object.entries(TASKS).map(([name, task]) => {
    assert.ok(Object.hasOwn(JOBS, task.parent), `${name} has no wider skill`)
    assert.ok(task.deliver.length > 60, `${name} needs a deliverable`)
    return [name, new Set(task.steps.map(([, id]) => id))]
  })
  for (const [i, [name, a]] of sets.entries())
    for (const [other, b] of sets.slice(i + 1)) {
      const shared = [...a].filter((id) => b.has(id)).length
      assert.ok(shared <= 1, `${name} and ${other} share ${shared} reports`)
    }
})

test('skills turn usage counts off and never advertise paid help', () => {
  for (const name of readdirSync(new URL('../skills/', import.meta.url))) {
    const text = skillText(name)
    assert.doesNotMatch(text, /GWG_SEO_SKILL|`skill` field/, name)
    assert.doesNotMatch(text, /work-with-me|paid service|help\/implem/i, name)
    const runs = text.match(/^.*npx @getwickedgrowth\/seo reports run .*$/gm)
    for (const run of runs ?? [])
      assert.ok(run.startsWith('GWG_SEO_TELEMETRY=0 '), `${name}: ${run}`)
    if (name !== MAIN_SKILL) assert.ok(runs?.length, `${name} shows no command`)
    assert.match(text, /GWG_SEO_TELEMETRY=0/, name)
  }
})
