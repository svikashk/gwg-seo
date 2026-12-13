import { coverageGaps, encoded, type Report } from './model.js'
import { toCsv } from './reports/outcomes-analysis.js'

/**
 * CSV for any report: a report-provided CSV (data.rendered from format: csv)
 * when present, else the first array of objects in data (rows, issues,
 * actions, pages, results first), else the findings.
 */
function reportCsv(value: Report) {
  const data = (value.data ?? {}) as Record<string, unknown>
  if (typeof data.rendered === 'string' && data.rendered.includes(','))
    return data.rendered
  const isRows = (v: unknown): v is Record<string, unknown>[] =>
    Array.isArray(v) &&
    v.length > 0 &&
    v.every((x) => x && typeof x === 'object' && !Array.isArray(x))
  for (const key of ['rows', 'issues', 'actions', 'pages', 'results'])
    if (isRows(data[key])) return toCsv(data[key] as Record<string, unknown>[])
  for (const v of Object.values(data)) if (isRows(v)) return toCsv(v)
  return toCsv(value.findings, [
    'code',
    'severity',
    'url',
    'observation',
    'verify',
  ])
}

export function renderReport(
  value: Report,
  format: 'json' | 'html' | 'markdown' | 'csv' = 'json',
) {
  if (format === 'json') return encoded(value)
  if (format === 'csv') return reportCsv(value)
  const escapeHtml = (input: string) =>
    input.replace(
      /[&<>"']/g,
      (c) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[c] ?? c,
    )
  const groups = [
    { label: 'Coverage limits', lines: coverageGaps(value.coverage) },
    { label: 'Method notes', lines: value.coverage.notes ?? [] },
  ].filter(({ lines }) => lines.length)
  if (format === 'markdown')
    return `# ${value.id}\n\nGenerated: ${value.generatedAt}\n\nCoverage: ${value.coverage.status}\n\n${groups.map(({ label, lines }) => `## ${label}\n\n${lines.map((r) => `- ${escapeHtml(r)}`).join('\n')}`).join('\n\n')}\n\n${'`'.repeat(6)}json\n${encoded(value).replace(/`/g, '\\u0060')}\n${'`'.repeat(6)}\n`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(value.id)} | GWG SEO</title><style>body{margin:3rem auto;padding:0 1rem;max-width:72rem;background:#f5f3ed;color:#1b1d19;font:17px/1.6 system-ui}h1{letter-spacing:-.04em}small,pre{font-family:monospace}pre{white-space:pre-wrap;overflow-wrap:anywhere;border-top:1px solid;padding-top:1rem}li{margin:.7rem 0}a{color:#20753c}</style></head><body><small>GET WICKED GROWTH / SEO REPORT</small><h1>${escapeHtml(value.id)}</h1><p>${escapeHtml(value.generatedAt)} · Coverage: ${escapeHtml(value.coverage.status)}</p>${groups.map(({ label, lines }) => `<h2>${label}</h2><ul>${lines.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>`).join('')}<h2>Observations</h2><ol>${value.findings.map((f) => `<li><strong>${escapeHtml(f.code)}</strong>: ${escapeHtml(f.observation)}<br><small>${escapeHtml(f.url)}</small><br>${escapeHtml(f.verify)}</li>`).join('')}</ol><h2>Acquired evidence</h2><pre>${escapeHtml(encoded(value.data))}</pre></body></html>`
}
