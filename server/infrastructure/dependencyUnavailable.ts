export class DependencyUnavailable extends Error {}

const databaseCodes = new Set(['P1001', 'P1002', 'P1017', 'P2021', 'P2022', 'P2024', 'P2037'])
const redisErrors = new Set(['ClientOfflineError', 'ClientClosedError', 'ConnectionTimeoutError', 'SocketClosedUnexpectedlyError'])

export function isDependencyUnavailable(error: unknown): boolean {
  if (error instanceof DependencyUnavailable) return true
  if (!(error instanceof Error)) return false
  const code = 'code' in error ? String(error.code) : ''
  return databaseCodes.has(code) || redisErrors.has(error.constructor.name) ||
    ['auth/internal-error', 'app/network-error', 'app/network-timeout'].includes(code)
}
