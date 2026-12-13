import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { type LargeMeta, type LargePage, largeFiles } from './large-crawl.js'
import {
  Buckets,
  edgeBlocks,
  FpTable,
  hash16,
  jsonLines,
} from './large-store.js'
import { webUrl } from './model.js'

/** Per-node bits kept in memory for graph and log joins. */
export const NODE = {
  indexable: 1,
  noindex: 2,
  redirect: 4,
  sitemap: 8,
  canonicalized: 16,
  error: 32,
} as const

/**
 * Compact in-memory index of a saved large crawl: fingerprint table mapping
 * URL to node (record sequence), plus per-node status, depth, words and bits.
 * URLs themselves stay on disk.
 */
export function loadIndex(dir: string, records: number) {
  const files = largeFiles(dir)
  const table = new FpTable(Math.max(1 << 14, records * 2)).columns()
  let n = 0
  let status = new Uint16Array(Math.max(16, records)),
    depth = new Int32Array(Math.max(16, records)),
    words = new Uint32Array(Math.max(16, records)),
    bits = new Uint8Array(Math.max(16, records))
  for (const r of jsonLines<LargePage>(files.records)) {
    if (r.i >= status.length) {
      const size = Math.max(r.i + 1, status.length * 2)
      const s2 = new Uint16Array(size)
      s2.set(status)
      status = s2
      const d2 = new Int32Array(size)
      d2.set(depth)
      depth = d2
      const w2 = new Uint32Array(size)
      w2.set(words)
      words = w2
      const b2 = new Uint8Array(size)
      b2.set(bits)
      bits = b2
    }
    const s = table.insertUrl(r.url)
    table.node[s] = r.i
    table.status[s] = r.status
    status[r.i] = r.status
    depth[r.i] = r.depth
    words[r.i] = r.words
    bits[r.i] =
      (r.ix === 'indexable' ? NODE.indexable : 0) |
      (r.ix === 'noindex' ? NODE.noindex : 0) |
      (r.ix === 'redirect' ? NODE.redirect : 0) |
      (r.sitemap ? NODE.sitemap : 0) |
      (r.ix === 'canonicalized' ? NODE.canonicalized : 0) |
      (['error', 'client-error', 'server-error', 'blocked'].includes(r.ix)
        ? NODE.error
        : 0)
    n = Math.max(n, r.i + 1)
  }
  return {
    table,
    n,
    status: status.subarray(0, n),
    depth: depth.subarray(0, n),
    words: words.subarray(0, n),
    bits: bits.subarray(0, n),
    nodeOf(url: string) {
      let u: string
      try {
        u = webUrl(url)
      } catch {
        return -1
      }
      const s = table.findUrl(u)
      return s >= 0 ? (table.node[s] as number) : -1
    },
  }
}
export type CrawlIndex = ReturnType<typeof loadIndex>

/** URLs for a set of node ids, read from records.jsonl in one pass. */
export function urlsOf(dir: string, nodes: Iterable<number>) {
  const want = new Set(nodes),
    out = new Map<number, string>()
  if (!want.size) return out
  for (const r of jsonLines<LargePage>(largeFiles(dir).records))
    if (want.has(r.i)) {
      out.set(r.i, r.url)
      if (out.size === want.size) break
    }
  return out
}

/**
 * Internal PageRank by power iteration over a disk-backed edge list.
 * Edges are first resolved to node ids into a compact adjacency file
 * (graph.bin, int32 targets grouped by source) that is streamed once per
 * iteration; only the rank vectors and out-degrees live in memory.
 */
export function pageRank(
  dir: string,
  index: CrawlIndex,
  options: {
    damping?: number
    maxIterations?: number
    tolerance?: number
  } = {},
) {
  const damping = options.damping ?? 0.85,
    maxIterations = options.maxIterations ?? 100,
    tolerance = options.tolerance ?? 1e-9
  const n = index.n
  const outdeg = new Uint32Array(n),
    indeg = new Uint32Array(n)
  const graphPath = join(largeFiles(dir).work, `graph-${process.pid}.bin`)
  rmSync(graphPath, { force: true })
  mkdirSync(largeFiles(dir).work, { recursive: true, mode: 0o700 })
  const fd = openSync(graphPath, 'w', 0o600)
  let edges = 0
  // Sources in edges.bin are in ascending record order; store [src, count]
  // headers followed by targets.
  try {
    for (const block of edgeBlocks(largeFiles(dir).edges)) {
      if (block.seq >= n) continue
      const targets: number[] = []
      for (let k = 0; k < block.targets.length; k += 2) {
        const s = index.table.find(
          block.targets[k] as number,
          block.targets[k + 1] as number,
        )
        const t = s >= 0 ? (index.table.node[s] as number) : -1
        if (t >= 0 && t !== block.seq) targets.push(t)
      }
      if (!targets.length) continue
      const buf = Buffer.allocUnsafe(8 + targets.length * 4)
      buf.writeInt32LE(block.seq, 0)
      buf.writeInt32LE(targets.length, 4)
      targets.forEach((t, i) => {
        buf.writeInt32LE(t, 8 + i * 4)
        indeg[t] = (indeg[t] as number) + 1
      })
      writeSync(fd, buf)
      outdeg[block.seq] = (outdeg[block.seq] as number) + targets.length
      edges += targets.length
    }
  } finally {
    closeSync(fd)
  }
  let rank = new Float64Array(n).fill(n ? 1 / n : 0),
    next = new Float64Array(n)
  let iterations = 0,
    delta = 0
  const chunk = Buffer.allocUnsafe(1 << 20)
  for (; iterations < maxIterations && n; iterations++) {
    let dangling = 0
    for (let i = 0; i < n; i++) if (!outdeg[i]) dangling += rank[i] as number
    const base = (1 - damping) / n + (damping * dangling) / n
    next.fill(base)
    const rfd = openSync(graphPath, 'r')
    try {
      let pos = 0,
        carry = Buffer.alloc(0)
      for (;;) {
        const got = readSync(rfd, chunk, 0, chunk.length, pos)
        if (!got) break
        pos += got
        let buf = carry.length
          ? Buffer.concat([carry, chunk.subarray(0, got)])
          : chunk.subarray(0, got)
        let at = 0
        while (at + 8 <= buf.length) {
          const src = buf.readInt32LE(at),
            count = buf.readInt32LE(at + 4)
          if (at + 8 + count * 4 > buf.length) break
          const share =
            (damping * (rank[src] as number)) / (outdeg[src] as number)
          for (let k = 0; k < count; k++) {
            const t = buf.readInt32LE(at + 8 + k * 4)
            next[t] = (next[t] as number) + share
          }
          at += 8 + count * 4
        }
        buf = buf.subarray(at)
        carry = Buffer.from(buf)
      }
    } finally {
      closeSync(rfd)
    }
    delta = 0
    for (let i = 0; i < n; i++)
      delta += Math.abs((next[i] as number) - (rank[i] as number))
    ;[rank, next] = [next, rank]
    if (delta < tolerance) {
      iterations++
      break
    }
  }
  rmSync(graphPath, { force: true })
  return { rank, indeg, outdeg, edges, iterations, delta, damping }
}

type ComparePage = {
  url: string
  status: number
  title: string
  description: string
  canonical: string
  indexable: boolean
  noindex: boolean
}
/**
 * Streaming diff of two large crawls: both record files are partitioned into
 * URL-hash buckets on disk, then each bucket pair is compared in memory.
 */
export function diffLarge(
  a: { dir: string; meta: LargeMeta; generatedAt: string },
  b: { dir: string; meta: LargeMeta; generatedAt: string },
  limit = 500,
) {
  const work = join(largeFiles(b.dir).work, `compare-${process.pid}`)
  const fill = (dir: string, name: string) => {
    const buckets = new Buckets(work, name, 32)
    let count = 0
    for (const r of jsonLines<LargePage>(largeFiles(dir).records)) {
      count++
      const p: ComparePage = {
        url: r.url,
        status: r.status,
        title: r.title,
        description: r.description,
        canonical: r.canonical,
        indexable: r.ix === 'indexable',
        noindex: r.ix === 'noindex',
      }
      buckets.add(hash16(r.url), JSON.stringify(p))
    }
    return { buckets, count }
  }
  const before = fill(a.dir, 'before'),
    after = fill(b.dir, 'after')
  const added: string[] = [],
    removed: string[] = []
  const changes: {
    url: string
    field: 'status' | 'title' | 'canonical' | 'indexable' | 'description'
    before: string | number | boolean
    after: string | number | boolean
  }[] = []
  const totals = { added: 0, removed: 0, changes: 0 }
  const noindexAdded = new Set<string>()
  const iterB = after.buckets.buckets()
  for (const mapA of before.buckets.buckets()) {
    const mapB = iterB.next().value as Map<string, string[]>
    const old = new Map<string, ComparePage>()
    for (const values of mapA.values())
      for (const v of values) {
        const p = JSON.parse(v) as ComparePage
        old.set(p.url, p)
      }
    for (const values of mapB.values())
      for (const v of values) {
        const p = JSON.parse(v) as ComparePage
        const q = old.get(p.url)
        if (!q) {
          totals.added++
          if (added.length < limit) added.push(p.url)
          continue
        }
        old.delete(p.url)
        if (p.noindex && !q.noindex && noindexAdded.size < limit)
          noindexAdded.add(p.url)
        for (const field of [
          'status',
          'indexable',
          'canonical',
          'title',
          'description',
        ] as const)
          if (q[field] !== p[field]) {
            totals.changes++
            if (changes.length < limit)
              changes.push({
                url: p.url,
                field,
                before: q[field],
                after: p[field],
              })
          }
      }
    for (const url of old.keys()) {
      totals.removed++
      if (removed.length < limit) removed.push(url)
    }
  }
  before.buckets.cleanup()
  after.buckets.cleanup()
  rmSync(work, { recursive: true, force: true })
  added.sort()
  removed.sort()
  changes.sort(
    (x, y) => x.url.localeCompare(y.url) || x.field.localeCompare(y.field),
  )
  return {
    before: { generatedAt: a.generatedAt, pages: before.count },
    after: { generatedAt: b.generatedAt, pages: after.count },
    totals,
    noindexAdded,
    addedPages: added,
    removedPages: removed,
    changes,
    newFindings: [],
    absentFindings: [],
    note: 'A removed page can mean the crawl did not reach it. Compare coverage before concluding anything was fixed or deleted.',
  }
}
