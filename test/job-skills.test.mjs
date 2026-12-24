import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { listReports } from '../dist/index.js'
import { JOBS, render, SHARED } from '../scripts/build-skills.mjs'

const reports = new Map(listReports().map((report) => [report.id, report]))
const skillText = (name) =>
  readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8')

test('every report belongs to exactly one skill', () => {
  const placed = [
    ...SHARED,
    ...Object.values(JOBS).flatMap(([, , rows]) => rows.map(([, id]) => id)),
  ]
  assert.deepEqual(placed.toSorted(), [...reports.keys()].toSorted())
  for (const id of SHARED) assert.ok(skillText('gwg-seo').includes(id))
})

test('skill files match their source and the skills.sh format', () => {
  const folders = readdirSync(new URL('../skills/', import.meta.url))
  assert.deepEqual(
    folders.toSorted(),
    ['gwg-seo', ...Object.keys(JOBS)].toSorted(),
  )
  for (const [name, [description]] of Object.entries(JOBS)) {
    assert.match(name, /^[a-z]+(-[a-z]+)*$/)
    assert.ok(description.length <= 1024, `${name} description is too long`)
    assert.equal(
      skillText(name),
      render(name, reports),
      `${name} is out of date`,
    )
  }
})
