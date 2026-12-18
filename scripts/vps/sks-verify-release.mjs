#!/usr/bin/env node
// Checks a release tarball and its extracted tree before anything from it is used (docs/HOSTINGER_VPS_PLAN.md §9.2).
//   list <archive> [--max-entries N] [--max-bytes N] [--max-stream N]   read the tar headers only; refuse unsafe entries
//   tree <dir> <shop> <sha>                                             compare the extracted tree with its manifest
//   --selftest                                                          build hostile archives and trees, expect refusals
// Output is short and never echoes more than a sanitized path. Exit: 0 ok, 3 refused, 2 usage.
// No dependencies. Runs as an unprivileged user inside the unpack sandbox.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

export class Refused extends Error {}
const refuse = (why, name) => new Refused(name === undefined ? why : `${why}: ${clean(name)}`)
const clean = value => String(value).replace(/[^\x20-\x7e]/g, '?').slice(0, 120)

export const DEFAULT_LIMITS = { entries: 60_000, bytes: 700 * 2 ** 20, stream: 1.2 * 2 ** 30 }

const octal = (buf, label) => {
  if (buf[0] & 0x80) throw refuse(`base-256 number in ${label}`)
  const text = buf.toString('latin1').replace(/[\0 ]+$/g, '').replace(/^ +/, '')
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) throw refuse(`bad number in ${label}`)
  return parseInt(text, 8)
}

// A relative path with no empty, "." or ".." parts other than a leading "./".
export function safeName(raw) {
  if (raw.length === 0 || raw.length > 4096) throw refuse('bad name length')
  if (/[\0-\x1f\x7f\\]/.test(raw)) throw refuse('control or backslash in name', raw)
  if (raw.startsWith('/')) throw refuse('absolute path', raw)
  const parts = raw.replace(/^(\.\/)+/, '').replace(/\/+$/, '').split('/')
  for (const part of parts) if (part === '..') throw refuse('parent path', raw)
  if (parts.some(part => part === '' )) throw refuse('empty path part', raw)
  return parts.join('/')
}

class TarChecker {
  constructor(limits) {
    this.limits = limits
    this.head = Buffer.alloc(512)
    this.hlen = 0
    this.skip = 0
    this.pad = 0
    this.collect = null
    this.longName = null
    this.zeros = 0
    this.done = false
    this.total = 0
    this.entries = 0
    this.bytes = 0
    this.seen = new Set()
  }

  push(chunk) {
    this.total += chunk.length
    if (this.total > this.limits.stream) throw refuse('archive expands too far')
    let off = 0
    while (off < chunk.length) {
      if (this.done) {
        for (; off < chunk.length; off++) if (chunk[off] !== 0) throw refuse('data after the end of the archive')
        break
      }
      if (this.skip > 0) {
        const n = Math.min(this.skip, chunk.length - off)
        if (this.collect) this.collect.push(chunk.subarray(off, off + n))
        this.skip -= n
        off += n
        if (this.skip === 0 && this.collect) this.finishLongName()
        continue
      }
      const n = Math.min(512 - this.hlen, chunk.length - off)
      chunk.copy(this.head, this.hlen, off, off + n)
      this.hlen += n
      off += n
      if (this.hlen === 512) {
        this.hlen = 0
        this.header(this.head)
      }
    }
  }

  finishLongName() {
    const data = Buffer.concat(this.collect).subarray(0, this.longSize)
    this.collect = null
    this.longName = data.toString('utf8').replace(/\0+$/, '')
  }

  header(h) {
    if (h.every(byte => byte === 0)) {
      if (++this.zeros >= 2) this.done = true
      return
    }
    this.zeros = 0
    let sum = 0
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]
    if (sum !== octal(h.subarray(148, 156), 'checksum')) throw refuse('bad header checksum')
    const type = String.fromCharCode(h[156] || 0x30)
    const mode = octal(h.subarray(100, 108), 'mode')
    const size = octal(h.subarray(124, 136), 'size')
    const magic = h.subarray(257, 262).toString('latin1')
    let name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    if (magic === 'ustar') {
      const prefix = h.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '')
      if (prefix) name = prefix + '/' + name
    }
    if (type === 'L') {
      if (size === 0 || size > 4096) throw refuse('bad long name size')
      this.collect = []
      this.longSize = size
      this.skip = Math.ceil(size / 512) * 512
      return
    }
    if (this.longName !== null) { name = this.longName; this.longName = null }
    if (!['0', '5'].includes(type)) throw refuse(`entry type "${clean(type)}" is not allowed`, name)
    if (mode & 0o7000) throw refuse('setuid, setgid or sticky bit', name)
    // GNU tar starts an archive made with "-C dir ." with the entry "./". That is the extraction root itself.
    if (type === '5' && /^(\.\/?)+$/.test(name)) {
      if (size !== 0) throw refuse('directory with data', name)
      return
    }
    const key = safeName(name)
    if (this.seen.has(key)) throw refuse('duplicate path', name)
    this.seen.add(key)
    if (++this.entries > this.limits.entries) throw refuse('too many entries')
    if (type === '5') {
      if (size !== 0) throw refuse('directory with data', name)
      return
    }
    this.bytes += size
    if (this.bytes > this.limits.bytes) throw refuse('too many bytes in files')
    this.skip = Math.ceil(size / 512) * 512
  }

  finish() {
    if (!this.done) throw refuse('archive is not terminated')
    return { entries: this.entries, bytes: this.bytes }
  }
}

export async function listArchive(file, limits = DEFAULT_LIMITS) {
  const fd = fs.openSync(file, 'r')
  const magic = Buffer.alloc(2)
  fs.readSync(fd, magic, 0, 2, 0)
  fs.closeSync(fd)
  const checker = new TarChecker(limits)
  const sink = new Writable({
    write(chunk, _enc, cb) {
      try { checker.push(chunk); cb() } catch (error) { cb(error) }
    },
  })
  const stages = [fs.createReadStream(file)]
  if (magic[0] === 0x1f && magic[1] === 0x8b) stages.push(zlib.createGunzip())
  await pipeline(...stages, sink)
  return checker.finish()
}

const sha256 = file => new Promise((resolve, reject) => {
  const hash = createHash('sha256')
  fs.createReadStream(file).on('data', d => hash.update(d)).on('error', reject).on('end', () => resolve(hash.digest('hex')))
})

export async function verifyTree(dir, shop, sha) {
  const manifestPath = path.join(dir, 'manifest.json')
  const st = fs.lstatSync(manifestPath, { throwIfNoEntry: false })
  if (!st || !st.isFile()) throw refuse('manifest.json is missing')
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) } catch { throw refuse('manifest.json is not JSON') }
  if (manifest.version !== 1 || typeof manifest.files !== 'object' || manifest.files === null) throw refuse('manifest has the wrong shape')
  if (manifest.sha !== sha) throw refuse('manifest commit does not match the request')
  if (manifest.shop !== shop) throw refuse('manifest shop does not match the request')
  const wanted = new Map()
  for (const [name, info] of Object.entries(manifest.files)) {
    const key = safeName(name)
    if (key === 'manifest.json') throw refuse('manifest lists itself')
    if (typeof info?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(info.sha256) || !Number.isSafeInteger(info.size)) throw refuse('bad manifest entry', name)
    wanted.set(key, info)
  }
  const found = []
  const walk = rel => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name
      const info = fs.lstatSync(path.join(dir, next))
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw refuse('not a plain file or directory', next)
      if (info.mode & 0o7000) throw refuse('special mode bits', next)
      if (info.isDirectory()) walk(next)
      else if (next !== 'manifest.json') found.push([next, info])
    }
  }
  walk('')
  for (const [name, info] of found) {
    const want = wanted.get(name)
    if (!want) throw refuse('file is not in the manifest', name)
    if (info.size !== want.size) throw refuse('size differs from the manifest', name)
    if (await sha256(path.join(dir, name)) !== want.sha256) throw refuse('hash differs from the manifest', name)
    wanted.delete(name)
  }
  if (wanted.size) throw refuse('manifest lists a file that is missing', wanted.keys().next().value)
  return { files: found.length }
}

// ---- self test ---------------------------------------------------------------------------------------------------
function tarEntry({ name, type = '0', mode = 0o644, data = Buffer.alloc(0), size, link = '', magic = 'ustar\0' }) {
  const h = Buffer.alloc(512)
  const put = (value, at, len) => h.write(value, at, len, 'latin1')
  put(name.slice(0, 100), 0, 100)
  put(mode.toString(8).padStart(7, '0'), 100, 8)
  put('0000000', 108, 8)
  put('0000000', 116, 8)
  put((size ?? data.length).toString(8).padStart(11, '0'), 124, 12)
  put('00000000000', 136, 12)
  put(type, 156, 1)
  put(link, 157, 100)
  put(magic, 257, 6)
  put('00', 263, 2)
  put('        ', 148, 8)
  let sum = 0
  for (const byte of h) sum += byte
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([h, data, pad])
}
const END = Buffer.alloc(1024)
const tarOf = (...entries) => Buffer.concat([...entries, END])

export async function selfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sks-verify-'))
  let failures = 0
  const expect = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`); if (!ok) failures++ }
  const small = { entries: 50, bytes: 4096, stream: 2 ** 20 }
  const body = Buffer.from('hello')
  const archives = {
    good: [tarOf(tarEntry({ name: './', type: '5', mode: 0o755 }), tarEntry({ name: './a.txt', data: body })), true],
    'good gzip': [zlib.gzipSync(tarOf(tarEntry({ name: 'a.txt', data: body }))), true],
    'good long name': [tarOf(tarEntry({ name: '././@LongLink', type: 'L', data: Buffer.from('x/' + 'd'.repeat(150) + '\0') }), tarEntry({ name: 'short', data: body })), true],
    'absolute path': [tarOf(tarEntry({ name: '/etc/passwd', data: body })), false],
    'parent path': [tarOf(tarEntry({ name: 'a/../../b', data: body })), false],
    'parent via long name': [tarOf(tarEntry({ name: '././@LongLink', type: 'L', data: Buffer.from('../x\0') }), tarEntry({ name: 'short', data: body })), false],
    symlink: [tarOf(tarEntry({ name: 'l', type: '2', link: '/etc' })), false],
    hardlink: [tarOf(tarEntry({ name: 'h', type: '1', link: 'a' })), false],
    'char device': [tarOf(tarEntry({ name: 'd', type: '3' })), false],
    fifo: [tarOf(tarEntry({ name: 'f', type: '6' })), false],
    pax: [tarOf(tarEntry({ name: 'p', type: 'x', data: Buffer.from('30 path=/x\n') })), false],
    setuid: [tarOf(tarEntry({ name: 's', mode: 0o4755, data: body })), false],
    setgid: [tarOf(tarEntry({ name: 's', mode: 0o2755, data: body })), false],
    sticky: [tarOf(tarEntry({ name: 'd', type: '5', mode: 0o1777 })), false],
    duplicate: [tarOf(tarEntry({ name: 'a', data: body }), tarEntry({ name: './a', data: body })), false],
    'directory with data': [tarOf(tarEntry({ name: 'd', type: '5', size: 5, data: body })), false],
    'too many bytes': [tarOf(tarEntry({ name: 'big', data: Buffer.alloc(8192) })), false],
    'not terminated': [Buffer.concat([tarEntry({ name: 'a', data: body })]), false],
    'data after end': [Buffer.concat([tarOf(tarEntry({ name: 'a', data: body })), Buffer.from('x')]), false],
    'bad checksum': [(() => { const t = tarOf(tarEntry({ name: 'a', data: body })); t[0] ^= 1; return t })(), false],
    'gzip bomb': [zlib.gzipSync(Buffer.alloc(8 * 2 ** 20)), false],
  }
  for (const [label, [bytes, ok]] of Object.entries(archives)) {
    const file = path.join(tmp, 'a.tar')
    fs.writeFileSync(file, bytes)
    let passed
    try { await listArchive(file, small); passed = true } catch (error) { passed = false; if (!(error instanceof Refused) && !/gzip|zlib|incorrect|unexpected/i.test(String(error.message))) { console.log(`unexpected error: ${error.message}`); failures++ } }
    expect(`archive ${label}: ${ok ? 'accepted' : 'refused'}`, passed === ok)
  }
  const many = path.join(tmp, 'many.tar')
  fs.writeFileSync(many, tarOf(...Array.from({ length: 60 }, (_, i) => tarEntry({ name: `f${i}`, data: body }))))
  expect('archive with too many entries: refused', await listArchive(many, small).then(() => false, e => e instanceof Refused))

  const sha = 'a'.repeat(40)
  const make = (name, mutate = () => {}) => {
    const dir = path.join(tmp, name)
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'x.js'), 'x')
    fs.writeFileSync(path.join(dir, 'sub', 'y.js'), 'yy')
    const files = {}
    for (const rel of ['x.js', 'sub/y.js']) {
      const data = fs.readFileSync(path.join(dir, rel))
      files[rel] = { sha256: createHash('sha256').update(data).digest('hex'), size: data.length }
    }
    const manifest = { version: 1, sha, shop: 'demo', files }
    mutate(dir, manifest)
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
    return dir
  }
  const trees = {
    good: [make('t-good'), 'demo', sha, true],
    'wrong shop': [make('t-shop'), 'other', sha, false],
    'wrong sha': [make('t-sha'), 'demo', 'b'.repeat(40), false],
    'changed file': [make('t-changed', dir => fs.writeFileSync(path.join(dir, 'x.js'), 'z')), 'demo', sha, false],
    'extra file': [make('t-extra', dir => fs.writeFileSync(path.join(dir, 'extra.js'), 'e')), 'demo', sha, false],
    'missing file': [make('t-missing', (dir, m) => { m.files['gone.js'] = { sha256: '0'.repeat(64), size: 1 } }), 'demo', sha, false],
    'traversal in manifest': [make('t-trav', (dir, m) => { m.files['../x'] = { sha256: '0'.repeat(64), size: 1 } }), 'demo', sha, false],
    'manifest lists itself': [make('t-self', (dir, m) => { m.files['manifest.json'] = { sha256: '0'.repeat(64), size: 1 } }), 'demo', sha, false],
  }
  try {
    fs.symlinkSync('x.js', path.join(make('t-link-src'), 'link'))
    const linked = path.join(tmp, 't-link-src')
    trees['symlink in tree'] = [linked, 'demo', sha, false]
  } catch { console.log('SKIP symlink test (this system cannot make symlinks)') }
  for (const [label, [dir, shop, want, ok]] of Object.entries(trees)) {
    const passed = await verifyTree(dir, shop, want).then(() => true, e => { if (!(e instanceof Refused)) { console.log(`unexpected error: ${e.message}`); failures++ } return false })
    expect(`tree ${label}: ${ok ? 'accepted' : 'refused'}`, passed === ok)
  }
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(failures ? `${failures} FAILED` : 'all passed')
  return failures
}

// ---- command line ------------------------------------------------------------------------------------------------
async function main(argv) {
  const [cmd, ...rest] = argv
  if (cmd === '--selftest') return (await selfTest()) ? 1 : 0
  const limits = { ...DEFAULT_LIMITS }
  const flag = name => { const i = rest.indexOf(name); if (i < 0) return; const v = Number(rest[i + 1]); rest.splice(i, 2); if (!(v > 0)) throw new Error(`bad ${name}`); return v }
  if (cmd === 'list') {
    limits.entries = flag('--max-entries') ?? limits.entries
    limits.bytes = flag('--max-bytes') ?? limits.bytes
    limits.stream = flag('--max-stream') ?? limits.stream
    if (rest.length !== 1) { console.error('usage: list <archive> [--max-entries N] [--max-bytes N] [--max-stream N]'); return 2 }
    const r = await listArchive(rest[0], limits)
    console.log(`ok ${r.entries} entries ${r.bytes} bytes`)
    return 0
  }
  if (cmd === 'tree') {
    if (rest.length !== 3) { console.error('usage: tree <dir> <shop> <sha>'); return 2 }
    const r = await verifyTree(rest[0], rest[1], rest[2])
    console.log(`ok ${r.files} files match the manifest`)
    return 0
  }
  console.error('usage: sks-verify-release.mjs list|tree|--selftest')
  return 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => process.exit(code), error => {
    console.error(error instanceof Refused ? `refused: ${error.message}` : `error: ${error.message}`)
    process.exit(error instanceof Refused ? 3 : 1)
  })
}
