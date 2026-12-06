import { SocketTimeoutError, TimeoutError, TimeoutReadError } from 'redis'

export const isRedisTimeout = (error: unknown) => error instanceof TimeoutError ||
  error instanceof TimeoutReadError || error instanceof SocketTimeoutError

export class DependencyUnavailable extends Error {}

// P2028 (transaction expired or never started) and P2034 (write conflict) always end before COMMIT.
// Prisma 7.10.1 queues its transaction timeout behind a COMMIT in flight, so P2028 never follows one.
const databaseCodes = new Set(['P1001', 'P1002', 'P1017', 'P2021', 'P2022', 'P2024', 'P2028', 'P2034', 'P2037'])
const redisErrors = new Set(['ClientOfflineError', 'ClientClosedError', 'ConnectionTimeoutError', 'SocketClosedUnexpectedlyError'])
// PostgreSQL aborts the statement for these, so its transaction rolls back: statement timeout, lock timeout,
// serialization failure, deadlock.
const busySqlStates = new Set(['57014', '55P03', '40001', '40P01'])
// pg-pool raises these with no code when no connection is ready in time, before any query runs.
const connectTimeouts = new Map([
  ['timeout exceeded when trying to connect', 'PG_POOL_TIMEOUT'],
  ['Connection terminated due to connection timeout', 'PG_CONNECT_TIMEOUT'],
])

// A log-safe code when the database was too busy to finish before COMMIT, so a retry is safe; '' otherwise.
export function databaseBusy(error: unknown): string {
  if (!(error instanceof Error)) return ''
  const state = (error as { meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } }).meta
    ?.driverAdapterError?.cause?.originalCode
  if (typeof state === 'string' && busySqlStates.has(state)) return 'PG_' + state
  return connectTimeouts.get(error.message) ?? ''
}

export function isDependencyUnavailable(error: unknown): boolean {
  if (error instanceof DependencyUnavailable || isRedisTimeout(error)) return true
  if (!(error instanceof Error)) return false
  const code = 'code' in error ? String(error.code) : ''
  return databaseCodes.has(code) || redisErrors.has(error.constructor.name) || databaseBusy(error) !== '' ||
    ['auth/internal-error', 'app/network-error', 'app/network-timeout',
      'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND'].includes(code)
}
