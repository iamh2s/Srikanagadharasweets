import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { createHash } from 'node:crypto'
import type { PrismaClient } from '../generated/prisma/client.js'
import { checkoutDetails, sessionIdleMs, type IdentityServices, type Session } from '../security/identity.js'
import type { AdminMappingDenial } from '../security/authDiagnostics.js'
import type { createFoundation } from './foundation.js'

const sessionKey = (digest: string) => 'sks:auth:session:' + digest
const ownerKey = (uid: string) => 'sks:auth:owner:' + createHash('sha256').update(uid).digest('hex')
const idleTtl = (session: Session) => Math.min(session.expiresAt - Date.now(),
  sessionIdleMs(session.role))
const invalidTokenCodes = new Set([
  'auth/argument-error', 'auth/invalid-id-token', 'auth/id-token-expired', 'auth/id-token-revoked', 'auth/user-disabled', 'auth/user-not-found',
])
const errorCode = (error: unknown) => (error as { code?: string } | null)?.code ?? ''

export function firebaseAdminApp(projectId: string) {
  const appName = 'sks-server-' + projectId
  return getApps().find(item => item.name === appName)
    ?? initializeApp({ projectId, credential: applicationDefault() }, appName)
}

export async function adminMappingStatus(
  prisma: PrismaClient,
  configuredUid: string,
  uid: string,
): Promise<'active' | AdminMappingDenial> {
  if (uid !== configuredUid) return 'admin_uid_mismatch'
  const row = await prisma.administrator.findUnique({
    where: { id: 1 }, select: { firebaseUid: true, active: true, revokedAt: true, role: true },
  })
  if (!row) return 'administrator_missing'
  if (row.firebaseUid !== configuredUid) return 'administrator_conflict'
  if (row.revokedAt) return 'administrator_revoked'
  if (!row.active) return 'administrator_inactive'
  if (row.role !== 'SUPER_ADMIN') return 'administrator_role_mismatch'
  return 'active'
}

export function firebaseIdentity(prisma: PrismaClient, redis: ReturnType<typeof createFoundation>['redis'], projectId: string, superAdminUid: string, persistAdminActivity = false): IdentityServices {
  const auth = getAuth(firebaseAdminApp(projectId))
  return {
    async verify(idToken) {
      try {
        const claims = await auth.verifyIdToken(idToken, true)
        return { uid: claims.uid, phone: claims.phone_number, email: claims.email, emailVerified: claims.email_verified === true,
          provider: claims.firebase.sign_in_provider, authTime: claims.auth_time, picture: claims.picture,
          mfa: Boolean(claims.firebase.sign_in_second_factor) }
      } catch (error) {
        if (invalidTokenCodes.has(errorCode(error))) return null
        throw error
      }
    },
    async account(uid) {
      try {
        const user = await auth.getUser(uid)
        return { disabled: user.disabled, validAfter: Date.parse(user.tokensValidAfterTime ?? '') / 1000 || 0,
          photoUrl: user.providerData.find(provider => provider.providerId === 'google.com')?.photoURL }
      } catch (error) {
        if (errorCode(error) === 'auth/user-not-found') return null
        throw error
      }
    },
    async activeAdmin(uid, onDenied) {
      const status = await adminMappingStatus(prisma, superAdminUid, uid)
      if (status === 'active') return true
      onDenied?.(status)
      return false
    },
    async activeCustomer(uid) {
      return (await prisma.customer.findUnique({ where: { firebaseUid: uid }, select: { status: true } }))?.status === 'ACTIVE'
    },
    async registerCustomer(uid, email, phone) {
      const record = await prisma.customer.upsert({
        where: { firebaseUid: uid }, update: phone ? { phone } : {},
        create: { firebaseUid: uid, phone, email: email && email.length <= 254 ? email : null }, select: { status: true },
      })
      return record.status === 'ACTIVE'
    },
    async checkoutProfile(uid) {
      const customer = await prisma.customer.findUniqueOrThrow({
        where: { firebaseUid: uid }, select: { checkoutDetails: true, name: true, email: true, phone: true,
          addresses: { where: { isDefault: true, country: 'IN' }, orderBy: { id: 'asc' }, take: 1 } },
      })
      const saved = checkoutDetails.safeParse(customer.checkoutDetails)
      if (saved.success) return saved.data
      const user = await auth.getUser(uid)
      const address = customer.addresses[0]
      const phone = user.phoneNumber || customer.phone || ''
      return {
        name: address?.recipient || customer.name || user.displayName || '',
        email: (user.emailVerified && user.email) || customer.email || '',
        contact: /^\+91[6-9]\d{9}$/.test(phone) ? phone.slice(3) : '',
        street: [address?.addressLine1, address?.addressLine2].filter(Boolean).join(', '),
        city: address?.city || '', state: address?.state || '', pin: address?.postalCode || '',
      }
    },
    async saveCheckoutDetails(uid, details) {
      await prisma.customer.update({ where: { firebaseUid: uid }, data: { checkoutDetails: details } })
    },
    ...(persistAdminActivity && {
      async recordAdminActivity(uid: string, requestId: string, action: string) {
        await prisma.adminAuditEvent.create({ data: { actor: uid, requestId, action } })
      },
    }),
    async recordAdminLogin(uid) {
      const changed = await prisma.administrator.updateMany({
        where: { id: 1, firebaseUid: uid, active: true, revokedAt: null, role: 'SUPER_ADMIN' }, data: { lastLoginAt: new Date() },
      })
      if (changed.count !== 1) throw new Error('Administrator session unavailable.')
    },
    revokeFirebase: uid => auth.revokeRefreshTokens(uid),
    async allowSignIn(network) {
      const key = 'sks:auth:rate:' + createHash('sha256').update(network).digest('hex')
      const count = await redis.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]); end; return n",
        { keys: [key], arguments: ['900000'] },
      )
      return typeof count === 'number' && count <= 10
    },
    sessions: {
      async issue(digest, session) {
        await redis.multi()
          .set(sessionKey(digest), JSON.stringify(session), { PX: idleTtl(session) })
          .set(ownerKey(session.uid), digest, { PX: session.expiresAt - Date.now() })
          .exec()
      },
      async read(digest, renewIdle = true) {
        const key = sessionKey(digest)
        const record = await redis.get(key)
        if (!record) return null
        const session = JSON.parse(record) as Session
        const ttl = idleTtl(session)
        if (ttl <= 0 || await redis.get(ownerKey(session.uid)) !== digest) return null
        if (renewIdle) return await redis.pExpire(key, ttl) ? session : null
        const checkedAt = Date.now()
        const remaining = await redis.pTTL(key)
        return remaining > 0 ? { ...session, idleExpiresAt: Math.min(session.expiresAt, checkedAt + remaining) } : null
      },
      async remove(digest) { await redis.del(sessionKey(digest)) },
      async revokeAll(uid) { await redis.del(ownerKey(uid)) },
    },
  }
}
