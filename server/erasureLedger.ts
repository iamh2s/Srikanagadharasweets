// The erasure ledger for backups: `export` writes its ids to stdout (one per line, no personal data), and `load` adds an
// export read from stdin back to Redis before a restored shop reopens; the start-up sync then erases those rows again.
//   node server/dist/server/erasureLedger.js export > ledger.txt      (needs only the Redis address, see redisAddress)
//   node server/dist/server/erasureLedger.js load < ledger.txt
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { text } from 'node:stream/consumers'
import { createClient } from 'redis'
import { z } from 'zod'
import { erasureLedgerKey } from './infrastructure/customerErasure.js'

type Ledger = { sMembers(key: string): Promise<string[]>, sAdd(key: string, members: string[]): Promise<number> }
const kinds = new Set(['customer', 'enquiry', 'order'])
const ledgerId = (line: string) => {
  const [kind, id, ...rest] = line.split(':')
  return kinds.has(kind) && !rest.length && z.uuid().safeParse(id).success
}

// The host's sandboxed unit passes the address as a systemd credential; local runs use REDIS_URL. Never readEnvironment:
// production settings the unit doesn't get would refuse to start. The address carries a password, so no message prints it.
export function redisAddress(env: NodeJS.ProcessEnv) {
  let address = env.REDIS_URL
  if (env.CREDENTIALS_DIRECTORY) {
    try { address = readFileSync(join(env.CREDENTIALS_DIRECTORY, 'redis_url'), 'utf8') } catch { /* no credential: REDIS_URL */ }
  }
  address = address?.trim()
  if (!address) throw new Error('No Redis address.')
  if (!URL.canParse(address) || !['redis:', 'rediss:'].includes(new URL(address).protocol)) throw new Error('The Redis address must be redis:// or rediss://.')
  return address
}

// Members that aren't ledger ids are left out and counted on stderr, so drift shows in the backup log.
export async function exportLedger(redis: Ledger, log = (line: string) => console.error(line)) {
  const members = await redis.sMembers(erasureLedgerKey)
  const ids = members.filter(ledgerId)
  if (ids.length < members.length) log('erasure_ledger export skipped=' + (members.length - ids.length))
  return ids.sort().map(id => id + '\n').join('')
}

// All or nothing, so a damaged file is noticed; the message names the line, never its text. Loading twice is harmless.
export async function loadLedger(redis: Ledger, input: string) {
  const lines = input.split(/\r?\n/).filter(Boolean)
  const bad = lines.findIndex(line => !ledgerId(line))
  if (bad >= 0) throw new Error('Line ' + (bad + 1) + ' is not a ledger id.')
  if (lines.length) await redis.sAdd(erasureLedgerKey, lines)
  return lines.length
}

if (import.meta.main ?? (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  const mode = process.argv[2]
  const run = async () => {
    if (mode !== 'export' && mode !== 'load') throw new Error('Usage: erasureLedger.js export|load')
    const redis = createClient({ url: redisAddress(process.env), socket: { connectTimeout: 5000, reconnectStrategy: false } })
    redis.on('error', () => { /* connect() rejects; the label below is all that is printed */ })
    await redis.connect()
    try {
      if (mode === 'export') process.stdout.write(await exportLedger(redis))
      else console.error('erasure_ledger loaded=' + await loadLedger(redis, await text(process.stdin)))
    } finally { redis.destroy() }
  }
  void run().catch((error: unknown) => {
    // A code or our own message only: a Redis error can carry the address, and REDIS_URL carries a password.
    const { code, message } = Object(error) as { code?: unknown, message?: unknown }
    const own = typeof message === 'string' && /^(Usage|Line \d+|No Redis address|The Redis address must be)/.test(message) ? message : undefined
    console.error('erasure_ledger ' + (mode ?? '') + ' failed ' + (own ?? (typeof code === 'string' ? code : 'unreachable')).slice(0, 60))
    process.exitCode = 1
  })
}
