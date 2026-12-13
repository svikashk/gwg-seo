import { createHash } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { GwgError } from './model.js'

/** 64-bit URL fingerprint as two unsigned 32-bit halves (never 0/0). */
export function fingerprint(value: string): [number, number] {
  const d = createHash('sha1').update(value).digest()
  const hi = d.readUInt32LE(0)
  let lo = d.readUInt32LE(4)
  if (hi === 0 && lo === 0) lo = 1
  return [hi, lo]
}
/** Short content hash (16 hex chars of SHA-1). */
export const hash16 = (value: string) =>
  createHash('sha1').update(value).digest('hex').slice(0, 16)

export const SEEN = 1
export const SITEMAP = 2
export const FETCHED = 4

/**
 * Open-addressing hash set of 64-bit fingerprints with small typed-array
 * columns. About 9 bytes per slot for keys and flags, kept at or under 70%
 * load, so 100,000 URLs use roughly 2 MB. Optional columns (status, inlinks,
 * node index) are allocated only by the summary and graph passes.
 */
export class FpTable {
  hi: Uint32Array
  lo: Uint32Array
  flags: Uint8Array
  status?: Uint16Array
  inlinks?: Uint32Array
  node?: Int32Array
  size = 0
  private mask: number
  constructor(capacity = 1 << 14) {
    let cap = 1 << 10
    while (cap < capacity) cap *= 2
    this.mask = cap - 1
    this.hi = new Uint32Array(cap)
    this.lo = new Uint32Array(cap)
    this.flags = new Uint8Array(cap)
  }
  get capacity() {
    return this.mask + 1
  }
  get byteLength() {
    return (
      this.hi.byteLength +
      this.lo.byteLength +
      this.flags.byteLength +
      (this.status?.byteLength ?? 0) +
      (this.inlinks?.byteLength ?? 0) +
      (this.node?.byteLength ?? 0)
    )
  }
  /** Allocate the optional columns used after the crawl. */
  columns() {
    this.status ??= new Uint16Array(this.capacity)
    this.inlinks ??= new Uint32Array(this.capacity)
    if (!this.node) {
      this.node = new Int32Array(this.capacity)
      this.node.fill(-1)
    }
    return this as FpTable & {
      status: Uint16Array
      inlinks: Uint32Array
      node: Int32Array
    }
  }
  private probe(hi: number, lo: number) {
    let i = lo & this.mask
    for (;;) {
      const h = this.hi[i] as number,
        l = this.lo[i] as number
      if ((h === hi && l === lo) || (h === 0 && l === 0)) return i
      i = (i + 1) & this.mask
    }
  }
  /** Slot of an existing fingerprint, or -1. */
  find(hi: number, lo: number) {
    const i = this.probe(hi, lo)
    return this.hi[i] === 0 && this.lo[i] === 0 ? -1 : i
  }
  /** Slot of the fingerprint, inserting it if needed. */
  insert(hi: number, lo: number) {
    if ((this.size + 1) * 10 > this.capacity * 7) this.grow()
    const i = this.probe(hi, lo)
    if (this.hi[i] === 0 && this.lo[i] === 0) {
      this.hi[i] = hi
      this.lo[i] = lo
      this.size++
    }
    return i
  }
  findUrl(url: string) {
    const [h, l] = fingerprint(url)
    return this.find(h, l)
  }
  insertUrl(url: string) {
    const [h, l] = fingerprint(url)
    return this.insert(h, l)
  }
  private grow() {
    const old = {
      hi: this.hi,
      lo: this.lo,
      flags: this.flags,
      status: this.status,
      inlinks: this.inlinks,
      node: this.node,
    }
    const cap = this.capacity * 2
    this.mask = cap - 1
    this.hi = new Uint32Array(cap)
    this.lo = new Uint32Array(cap)
    this.flags = new Uint8Array(cap)
    this.status = old.status && new Uint16Array(cap)
    this.inlinks = old.inlinks && new Uint32Array(cap)
    this.node = old.node && new Int32Array(cap).fill(-1)
    for (let j = 0; j < old.hi.length; j++) {
      const h = old.hi[j] as number,
        l = old.lo[j] as number
      if (h === 0 && l === 0) continue
      const i = this.probe(h, l)
      this.hi[i] = h
      this.lo[i] = l
      this.flags[i] = old.flags[j] as number
      if (this.status && old.status) this.status[i] = old.status[j] as number
      if (this.inlinks && old.inlinks)
        this.inlinks[i] = old.inlinks[j] as number
      if (this.node && old.node) this.node[i] = old.node[j] as number
    }
  }
}

/**
 * Synchronous line reader over a file that may still be growing. Tracks the
 * byte offset of each line so a checkpoint can resume from a line boundary.
 */
export class LineReader {
  private fd: number
  private buf = Buffer.alloc(0)
  private readAt: number
  private start: number
  constructor(path: string, offset = 0) {
    this.fd = openSync(path, 'r')
    this.readAt = offset
    this.start = offset
  }
  /** Byte offset of the next unread line. */
  get position() {
    return this.start
  }
  next(): { offset: number; text: string } | undefined {
    for (;;) {
      const idx = this.buf.indexOf(10)
      if (idx >= 0) {
        const offset = this.start
        const text = this.buf.subarray(0, idx).toString('utf8')
        this.buf = this.buf.subarray(idx + 1)
        this.start += idx + 1
        return { offset, text }
      }
      const chunk = Buffer.allocUnsafe(1 << 18)
      const n = readSync(this.fd, chunk, 0, chunk.length, this.readAt)
      if (n === 0) return undefined
      this.readAt += n
      this.buf = this.buf.length
        ? Buffer.concat([this.buf, chunk.subarray(0, n)])
        : chunk.subarray(0, n)
    }
  }
  close() {
    closeSync(this.fd)
  }
}

/** Iterate parsed JSON lines of a file (rejects malformed complete lines). */
export function* jsonLines<T>(path: string): Generator<T> {
  if (!existsSync(path)) return
  const reader = new LineReader(path)
  try {
    for (let line = reader.next(); line; line = reader.next()) {
      if (!line.text) continue
      try {
        yield JSON.parse(line.text) as T
      } catch {
        throw new GwgError(
          'STORE_FORMAT',
          'A saved crawl record is corrupt. Start a fresh crawl.',
        )
      }
    }
  } finally {
    reader.close()
  }
}

/** Truncate a partially written last line (after a crash). Returns line count. */
export function repairLines(path: string) {
  if (!existsSync(path)) {
    writeFileSync(path, '', { mode: 0o600 })
    return 0
  }
  const fd = openSync(path, 'r+')
  try {
    const size = fstatSync(fd).size
    let lines = 0,
      lastEnd = 0,
      pos = 0
    const chunk = Buffer.allocUnsafe(1 << 18)
    while (pos < size) {
      const n = readSync(fd, chunk, 0, chunk.length, pos)
      if (!n) break
      for (let i = 0; i < n; i++)
        if (chunk[i] === 10) {
          lines++
          lastEnd = pos + i + 1
        }
      pos += n
    }
    if (lastEnd < size) ftruncateSync(fd, lastEnd)
    return lines
  } finally {
    closeSync(fd)
  }
}

/**
 * Edge blocks: [seq u32][count u32] then count x [hi u32][lo u32], little
 * endian. Keeps only complete blocks whose seq is below `records`.
 */
export function repairEdges(path: string, records: number) {
  if (!existsSync(path)) {
    writeFileSync(path, '', { mode: 0o600 })
    return
  }
  let keep = 0
  for (const block of edgeBlocks(path)) {
    if (block.seq >= records) break
    keep = block.end
  }
  const fd = openSync(path, 'r+')
  try {
    if (fstatSync(fd).size !== keep) ftruncateSync(fd, keep)
  } finally {
    closeSync(fd)
  }
}
export function edgeBlock(seq: number, edges: [number, number][]) {
  const buf = Buffer.allocUnsafe(8 + edges.length * 8)
  buf.writeUInt32LE(seq, 0)
  buf.writeUInt32LE(edges.length, 4)
  edges.forEach(([h, l], i) => {
    buf.writeUInt32LE(h, 8 + i * 8)
    buf.writeUInt32LE(l, 12 + i * 8)
  })
  return buf
}
/** Stream complete edge blocks. `targets` holds hi,lo pairs. */
export function* edgeBlocks(
  path: string,
): Generator<{ seq: number; targets: Uint32Array; end: number }> {
  if (!existsSync(path)) return
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    let pos = 0,
      buf = Buffer.alloc(0),
      bufAt = 0
    const ensure = (need: number) => {
      while (buf.length - (pos - bufAt) < need) {
        const readFrom = bufAt + buf.length
        if (readFrom >= size) return false
        const chunk = Buffer.allocUnsafe(Math.max(1 << 20, need))
        const n = readSync(fd, chunk, 0, chunk.length, readFrom)
        if (!n) return false
        buf = Buffer.concat([buf.subarray(pos - bufAt), chunk.subarray(0, n)])
        bufAt = pos
      }
      return true
    }
    for (;;) {
      if (!ensure(8)) return
      const at = pos - bufAt
      const seq = buf.readUInt32LE(at),
        count = buf.readUInt32LE(at + 4)
      if (count > 100_000 || !ensure(8 + count * 8)) return
      const a = pos - bufAt + 8
      const targets = new Uint32Array(count * 2)
      for (let i = 0; i < count * 2; i++)
        targets[i] = buf.readUInt32LE(a + i * 4)
      pos += 8 + count * 8
      yield { seq, targets, end: pos }
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Hash buckets on disk: lines are partitioned by the first byte of a hex key
 * so each bucket can be grouped in memory one at a time.
 */
export class Buckets {
  private pending: string[][]
  private sizes: number[]
  constructor(
    readonly dir: string,
    readonly name: string,
    readonly count = 64,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.pending = Array.from({ length: count }, () => [])
    this.sizes = new Array(count).fill(0)
    for (let b = 0; b < count; b++) rmSync(this.path(b), { force: true })
  }
  private path(b: number) {
    return join(this.dir, `${this.name}-${b}.tsv`)
  }
  add(key: string, value: string) {
    const b = Number.parseInt(key.slice(0, 2), 16) % this.count
    const line = `${key}\t${value}\n`
    this.pending[b]?.push(line)
    this.sizes[b] = (this.sizes[b] ?? 0) + line.length
    if ((this.sizes[b] as number) > 1 << 18) this.flush(b)
  }
  private flush(b: number) {
    const lines = this.pending[b] as string[]
    if (lines.length)
      appendFileSync(this.path(b), lines.join(''), { mode: 0o600 })
    this.pending[b] = []
    this.sizes[b] = 0
  }
  // A repeated footer can occur on every page. Retain at most five examples
  // for a key, even if one hash dominates a bucket.
  *groups(limit = 5) {
    for (let b = 0; b < this.count; b++) {
      this.flush(b)
      if (!existsSync(this.path(b))) continue
      const reader = new LineReader(this.path(b))
      const grouped = new Map<string, { count: number; examples: string[] }>()
      try {
        for (let line = reader.next(); line; line = reader.next()) {
          const tab = line.text.indexOf('\t')
          const key = line.text.slice(0, tab)
          const group = grouped.get(key) ?? { count: 0, examples: [] }
          group.count++
          if (group.examples.length < limit)
            group.examples.push(line.text.slice(tab + 1))
          grouped.set(key, group)
        }
      } finally {
        reader.close()
      }
      yield* grouped.values()
    }
  }
  /** Each bucket as a map of key to values, one bucket in memory at a time. */
  *buckets(): Generator<Map<string, string[]>> {
    for (let b = 0; b < this.count; b++) this.flush(b)
    for (let b = 0; b < this.count; b++) {
      const map = new Map<string, string[]>()
      if (existsSync(this.path(b)))
        for (const line of readFileSync(this.path(b), 'utf8').split('\n')) {
          const tab = line.indexOf('\t')
          if (tab < 0) continue
          const key = line.slice(0, tab)
          const list = map.get(key)
          if (list) list.push(line.slice(tab + 1))
          else map.set(key, [line.slice(tab + 1)])
        }
      yield map
    }
  }
  cleanup() {
    for (let b = 0; b < this.count; b++) rmSync(this.path(b), { force: true })
  }
}

/** Atomic small JSON write (temp file + rename). */
export function writeJson(path: string, value: unknown) {
  const temp = `${path}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
}
export function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

/** CSV cell, quoted, with spreadsheet formula prefixes neutralised. */
export function csvCell(value: unknown) {
  let s = value === undefined || value === null ? '' : String(value)
  if (/^(?:\s*[=+\-@]|[\t\r\n])/.test(s) && !/^-?\d+(\.\d+)?$/.test(s))
    s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
