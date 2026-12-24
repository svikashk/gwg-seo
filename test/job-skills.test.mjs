import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { listReports } from '../dist/index.js'
import { JOBS, render, SHARED } from '../scripts/build-skills.mjs'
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
  for (const id of SHARED) assert.ok(skillText('gwg-seo').includes(id))
})

test('skill files match their source and the skills.sh format', () => {
  const folders = readdirSync(new URL('../skills/', import.meta.url))
  const names = [...Object.keys(JOBS), ...Object.keys(TASKS)]
  assert.deepEqual(folders.toSorted(), ['gwg-seo', ...names].toSorted())
  for (const name of names) {
    const description = TASKS[name]?.description ?? JOBS[name][0]
    assert.match(name, /^[a-z]+(-[a-z]+)*$/)
    assert.ok(description.length <= 1024, `${name} description is too long`)
    assert.equal(
      skillText(name),
      render(name, reports),
      `${name} is out of date`,
    )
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
