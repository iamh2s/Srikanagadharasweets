import { databaseBusy, isRedisTimeout } from '../infrastructure/dependencyUnavailable.js'

export type AdminMappingDenial = 'admin_uid_mismatch' | 'administrator_missing' | 'administrator_conflict'
  | 'administrator_inactive' | 'administrator_revoked' | 'administrator_role_mismatch' | 'administrator_session_changed'

export type AdminSignInDenial = AdminMappingDenial | 'administrator_not_authorized' | 'identity_rejected'
  | 'google_identity_required' | 'mfa_required' | 'recent_sign_in_required'

export type AuthSessionStage =
  | 'sign_in_rate_limit' | 'parse_request' | 'firebase_verify_token' | 'postgres_admin_lookup'
  | 'captcha_verify' | 'postgres_customer_sync' | 'redis_session_remove'
  | 'postgres_admin_login' | 'redis_session_issue' | 'set_session_cookie'

const safeCodes = new Set([
  'app/invalid-credential', 'app/network-error', 'app/network-timeout',
  'auth/insufficient-permission', 'auth/internal-error', 'auth/project-not-found',
  'auth/configuration-not-found', 'auth/invalid-credential', 'auth/user-not-found',
  'ENOENT', 'EACCES', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
  'P1000', 'P1001', 'P1002', 'P1017', 'P2002', 'P2021', 'P2022', 'P2024', 'P2028', 'P2034', 'P2037',
])

const safeErrorNames = new Set([
  'ClientOfflineError', 'ClientClosedError', 'ConnectionTimeoutError', 'SocketClosedUnexpectedlyError',
  'PrismaClientInitializationError', 'PrismaClientKnownRequestError',
])

export function diagnosticErrorCode(error: unknown): string {
  if (isRedisTimeout(error)) return 'REDIS_TIMEOUT'
  const busy = databaseBusy(error)
  if (busy) return busy
  if (error instanceof Error) {
    if ('code' in error && typeof error.code === 'string' && safeCodes.has(error.code)) return error.code
    if (safeErrorNames.has(error.constructor.name)) return error.constructor.name
  }
  return 'UNKNOWN'
}

export function logAuthSessionFailure(requestId: string | undefined, stage: AuthSessionStage, status: number, error: unknown) {
  console.error(JSON.stringify({
    event: 'auth_session_failed', requestId, stage, status, code: diagnosticErrorCode(error),
  }))
}
