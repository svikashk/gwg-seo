import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'
import { runReport } from '../dist/index.js'

// Cover literal finding codes and the known report-specific code builders.
// New dynamic builders also need cases here and behavioral tests at the source.
test('the finding guide explains emitted checks and has one entry per code', async () => {
  const {
    data: { issues },
  } = await runReport('site.finding-guide', {})
  const guide = new Set()
  for (const issue of issues) {
    assert.match(issue.code, /^[a-z][a-z0-9-]+$/)
    assert.ok(!guide.has(issue.code), issue.code)
    guide.add(issue.code)
    const lookup = await runReport('site.finding-guide', { code: issue.code })
    assert.deepEqual(lookup.data.issues, [issue])
    for (const key of ['meaning', 'verify', 'whyItMatters', 'falsePositives'])
      assert.ok(issue[key]?.trim(), `${issue.code} ${key}`)
  }
  const missing = new Set()
  const checked = new Set()
  const root = new URL('../src/', import.meta.url)
  for (const name of readdirSync(root, { recursive: true })) {
    if (!name.endsWith('.ts') || name.endsWith('-issues.ts')) continue
    const source = ts.createSourceFile(
      name,
      readFileSync(new URL(name, root), 'utf8'),
      ts.ScriptTarget.ESNext,
      true,
    )
    const record = (value, prefix = '') => {
      if (!value) return
      if (ts.isConditionalExpression(value)) {
        record(value.whenTrue, prefix)
        record(value.whenFalse, prefix)
      } else if (ts.isStringLiteral(value) && /^[a-z]/.test(value.text)) {
        const code = prefix + value.text
        checked.add(code)
        if (!guide.has(code)) missing.add(`${name} ${code}`)
      }
    }
    function walk(node) {
      if (ts.isCallExpression(node)) {
        const helper = node.expression.getText(source)
        const first = node.arguments[0]
        if (
          ['finding', 'issue', 'addFinding', 'pushFinding'].includes(helper) ||
          (name === 'reports/ai-web.ts' && helper === 'add') ||
          (name === 'reports/migration.ts' && helper === 'flag')
        )
          record(first)
        if (
          name === 'reports/site-audit.ts' &&
          ['add', 'graded'].includes(helper)
        )
          record(first, 'audit-')
      }
      if (ts.isPropertyAssignment(node)) {
        const key = node.name.getText(source)
        const v = node.initializer
        if (key === 'code') record(v)
        if (name === 'reports/technical-index.ts' && ts.isStringLiteral(v)) {
          if (key === 'id' && v.text !== 'indexed') record(v, 'index-')
          if (
            key === 'check' &&
            !['conversion-event', 'sitemap'].includes(v.text)
          )
            record(v, 'setup-')
        }
        if (name === 'reports/search.ts' && key === 'type') record(v, 'fix-')
      }
      ts.forEachChild(node, walk)
    }
    walk(source)
  }
  assert.ok(
    checked.has('audit-titles') && checked.has('crm-first-page-unknown'),
  )
  assert.deepEqual([...missing], [])
})
