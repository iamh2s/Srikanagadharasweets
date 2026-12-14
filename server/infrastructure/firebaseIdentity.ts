import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { createHash } from 'node:crypto'
import type { PrismaClient } from '../generated/prisma/client.js'
import { checkoutDetails, googlePhoto, sessionIdleMs, type IdentityServices, type Session } from '../security/identity.js'
import type { AdminMappingDenial } from '../security/authDiagnostics.js'
import { acceptAdminInvitation, normaliseAdminEmail, type GoogleDirectory } from './superAdminManagement.js'
import type { createFoundation } from './foundation.js'

const sessionKey = (digest: string) => 'sks:auth:session:' + digest
// One live session per UID and scope, so an admin and a storefront session coexist (audit R3-1).
// Customer sessions keep the pre-scope key so live storefront sessions survive the deploy.
const ownerKey = (uid: string, role: Session['role']) =>
  'sks:auth:owner:' + (role === 'superAdmin' ? 'admin:' : '') + createHash('sha256').update(uid).digest('hex')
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

export async function adminMappingStatus(prisma: PrismaClient, uid: string, version?: number): Promise<'active' | AdminMappingDenial> {
  const row = await prisma.administrator.findUnique({
    where: { firebaseUid: uid }, select: { active: true, revokedAt: true, role: true, sessionVersion: true },
  })
  if (!row) return 'administrator_missing'
  if (row.revokedAt) return 'administrator_revoked'
  if (!row.active) return 'administrator_inactive'
  if (row.role !== 'SUPER_ADMIN') return 'administrator_role_mismatch'
  if (version !== undefined && row.sessionVersion !== version) return 'administrator_session_changed'
  return 'active'
}

export function firebaseGoogleDirectory(projectId: string): GoogleDirectory {
  const auth = getAuth(firebaseAdminApp(projectId))
  async function lookup(get: () => ReturnType<typeof auth.getUser>) {
    try {
      const user = await get()
      const email = normaliseAdminEmail(user.email)
      const google = user.providerData.find(provider => provider.providerId === 'google.com')
      if (user.disabled || !user.emailVerified || !email || normaliseAdminEmail(google?.email) !== email) return 'ineligible' as const
      return { uid: user.uid, email, displayName: (google?.displayName || user.displayName)?.slice(0, 120),
        photoUrl: googlePhoto(google?.photoURL) }
    } catch (error) {
      if (errorCode(error) === 'auth/user-not-found') return null
      throw error
    }
  }
  return { byEmail: email => lookup(() => auth.getUserByEmail(email)), byUid: uid => lookup(() => auth.getUser(uid)) }
}

const signInKey = (network: string) => 'sks:auth:rate:' + createHash('sha256').update(network).digest('hex')

export function firebaseIdentity(prisma: PrismaClient, redis: ReturnType<typeof createFoundation>['redis'], projectId: string, directory = firebaseGoogleDirectory(projectId), persistAdminActivity = false): IdentityServices {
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
        const google = user.providerData.find(provider => provider.providerId === 'google.com')
        return { disabled: user.disabled, validAfter: Date.parse(user.tokensValidAfterTime ?? '') / 1000 || 0,
          photoUrl: google?.photoURL, hasVerifiedGoogle: user.emailVerified && Boolean(google) }
      } catch (error) {
        if (errorCode(error) === 'auth/user-not-found') return null
        throw error
      }
    },
    async activeAdmin(uid, onDenied, version) {
      const status = await adminMappingStatus(prisma, uid, version)
      if (status === 'active') return true
      onDenied?.(status)
      return false
    },
    async acceptAdminInvitation(identity, requestId) {
      const email = normaliseAdminEmail(identity.email)
      if (!email || identity.provider !== 'google.com' || !identity.emailVerified) return false
      const account = await directory.byUid(identity.uid)
      if (!account || account === 'ineligible' || account.email !== email || account.uid !== identity.uid) return false
      return acceptAdminInvitation(prisma, account, requestId, identity.authTime)
    },
    async activeCustomer(uid) {
      return (await prisma.customer.findUnique({ where: { firebaseUid: uid }, select: { status: true } }))?.status === 'ACTIVE'
    },
    // The uid is set to null once the follow-up is DONE, so any row left means not done.
    async erasurePending(uid) {
      return Boolean(await prisma.customerErasureAccount.findFirst({ where: { firebaseUid: uid }, select: { erasureId: true } }))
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
    async recordAdminLogin(uid, authTime) {
      const [row] = await prisma.administrator.updateManyAndReturn({
        where: { firebaseUid: uid, active: true, revokedAt: null, role: 'SUPER_ADMIN',
          OR: [{ authNotBefore: null }, { authNotBefore: { lt: new Date(authTime * 1000) } }] },
        data: { lastLoginAt: new Date() }, select: { sessionVersion: true },
      })
      return row?.sessionVersion ?? null
    },
    revokeFirebase: uid => auth.revokeRefreshTokens(uid),
    // Refused sign-ins per address in a 15-minute window; the window starts at the first refusal.
    async allowSignIn(network) {
      return Number(await redis.get(signInKey(network)) ?? 0) < 10
    },
    async recordFailedSignIn(network) {
      await redis.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]); end; return n",
        { keys: [signInKey(network)], arguments: ['900000'] })
    },
    sessions: {
      async issue(digest, session) {
        await redis.multi()
          .set(sessionKey(digest), JSON.stringify(session), { PX: idleTtl(session) })
          .set(ownerKey(session.uid, session.role), digest, { PX: session.expiresAt - Date.now() })
          .exec()
      },
      async read(digest, renewIdle = true) {
        const key = sessionKey(digest)
        const record = await redis.get(key)
        if (!record) return null
        const session = JSON.parse(record) as Session
        const ttl = idleTtl(session)
        if (ttl <= 0 || await redis.get(ownerKey(session.uid, session.role)) !== digest) return null
        if (renewIdle) return await redis.pExpire(key, ttl) ? session : null
        const checkedAt = Date.now()
        const remaining = await redis.pTTL(key)
        return remaining > 0 ? { ...session, idleExpiresAt: Math.min(session.expiresAt, checkedAt + remaining) } : null
      },
      async remove(digest) { await redis.del(sessionKey(digest)) },
      async revokeAll(uid) { await redis.del([ownerKey(uid, 'customer'), ownerKey(uid, 'superAdmin')]) },
    },
  }
}
