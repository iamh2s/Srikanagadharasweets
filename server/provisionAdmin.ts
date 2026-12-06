import { applicationDefault, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.js'
import { readEnvironment } from './config/environment.js'
import { ownerRepairActor } from './infrastructure/superAdminManagement.js'
import { diagnosticErrorCode } from './security/authDiagnostics.js'

export async function provisionVerifiedOwner(db: Pick<PrismaClient, 'administrator'>, uid: string, displayName?: string) {
  const loadOwner = () => db.administrator.findFirst({
    where: { isOwner: true },
    select: { firebaseUid: true, role: true, active: true, revokedAt: true },
  })
  let owner = await loadOwner()
  let created = false
  if (!owner) {
    // The unique owner index and Firebase UID constraint resolve simultaneous bootstrap attempts.
    const result = await db.administrator.createMany({
      data: [{ firebaseUid: uid, isOwner: true, displayName: displayName?.slice(0, 120) }],
      skipDuplicates: true,
    })
    created = result.count === 1
    owner = await loadOwner()
  }
  if (!owner) return { ok: false, code: 'OWNER_MISSING' } as const
  if (owner.firebaseUid !== uid) return { ok: false, code: 'OWNER_UID_MISMATCH' } as const
  if (!owner.active || owner.revokedAt || owner.role !== 'SUPER_ADMIN') {
    return { ok: false, code: 'OWNER_INACTIVE' } as const
  }
  return { ok: true, code: created ? 'OWNER_CREATED' : 'OWNER_VERIFIED' } as const
}

// Prisma reports a failed raw query as P2010 and keeps the PostgreSQL SQLSTATE in the driver adapter error.
const postgresCode = (error: unknown) => (error as { meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } })
  ?.meta?.driverAdapterError?.cause?.originalCode

// One-time recovery for an owner row created under an earlier UID. The caller has already checked SUPER_ADMIN_UID in
// Firebase and that OWNER_UID_REPAIR equals it. Every failure leaves the row as it was and keeps startup blocked.
// shortcut: PostgreSQL only; port it with the owner trigger to codex/mysql-foundation before the MySQL cutover.
export async function repairOwnerUid(db: Pick<PrismaClient, '$transaction'>, uid: string, displayName?: string) {
  try {
    return await db.$transaction(async tx => {
      // A held lock fails the repair well inside the 10 s deadline (audit RP-5); Prisma's timeout doesn't stop a lock wait.
      await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`
      // The administrator management lock, taken first so the trigger change below needs no stronger lock.
      await tx.$executeRaw`LOCK TABLE "Administrator" IN SHARE ROW EXCLUSIVE MODE`
      const owner = await tx.administrator.findFirst({
        where: { isOwner: true }, select: { id: true, firebaseUid: true, role: true, active: true, revokedAt: true },
      })
      if (!owner) return { ok: false, code: 'OWNER_MISSING' } as const
      if (!owner.active || owner.revokedAt || owner.role !== 'SUPER_ADMIN') return { ok: false, code: 'OWNER_INACTIVE' } as const
      if (owner.firebaseUid === uid) return { ok: true, code: 'OWNER_VERIFIED' } as const
      if (await tx.administrator.count({ where: { firebaseUid: uid } })) return { ok: false, code: 'OWNER_REPAIR_CONFLICT' } as const
      const now = new Date()
      // AdminPasskey.adminUid follows the UID by ON UPDATE CASCADE, so revoke the earlier identity's passkeys before they
      // move to the new owner (audit RP-2).
      const passkeys = await tx.adminPasskey.updateMany({
        where: { adminUid: owner.firebaseUid, revokedAt: null }, data: { revokedAt: now },
      })
      // Only the table owner may switch the owner-protection trigger, and it stays off inside this transaction alone.
      await tx.$executeRaw`ALTER TABLE "Administrator" DISABLE TRIGGER "Administrator_protect_owner"`
      // Older sessions end. The earlier account's mailbox and photo go; the admin screen reads the new identity.
      await tx.administrator.update({ where: { id: owner.id }, data: {
        firebaseUid: uid, sessionVersion: { increment: 1 }, authNotBefore: now, passkeyEpoch: { increment: 1 },
        email: null, photoUrl: null, displayName: displayName?.slice(0, 120) ?? null,
      } })
      await tx.$executeRaw`ALTER TABLE "Administrator" ENABLE TRIGGER "Administrator_protect_owner"`
      const revoked = await tx.adminInvitation.updateMany({
        where: { invitedBy: owner.firebaseUid, acceptedAt: null, revokedAt: null }, data: { revokedAt: now },
      })
      await tx.adminAuditEvent.create({ data: {
        actor: ownerRepairActor, action: 'Administrator owner identity replaced', reference: String(owner.id),
        detail: 'Pending invitations revoked: ' + revoked.count + '; passkeys revoked: ' + passkeys.count, requestId: randomUUID(),
      } })
      return { ok: true, code: 'OWNER_UID_REPAIRED' } as const
    })
  } catch (error) {
    // 42501: not the table owner. Any other failure rolled back too, so the mismatch stands.
    return { ok: false, code: postgresCode(error) === '42501' ? 'OWNER_REPAIR_DENIED' : 'OWNER_UID_MISMATCH' } as const
  }
}

type OwnerIdentity = { disabled: boolean, emailVerified: boolean, providerData: { providerId: string }[], displayName?: string }
type OwnerDatabase = Pick<PrismaClient, 'administrator' | '$transaction' | '$disconnect'>

const firebaseOwner = (projectId: string, uid: string): Promise<OwnerIdentity> =>
  getAuth(initializeApp({ projectId, credential: applicationDefault() })).getUser(uid)
const ownerDatabase = (connectionString: string): OwnerDatabase =>
  new PrismaClient({ adapter: new PrismaPg({ connectionString, connectionTimeoutMillis: 2000 }) })

// Admin rights are read from the database on every request, so this check is a consistency alarm. It stops startup only
// when the owner row contradicts SUPER_ADMIN_UID. OWNER_MISSING fails safe, because owner-only routes then refuse everyone.
const blocksStartup = (code: string) =>
  ['OWNER_UID_MISMATCH', 'OWNER_INACTIVE', 'OWNER_REPAIR_CONFLICT', 'OWNER_REPAIR_DENIED'].includes(code)

// Resolves true when startup may continue.
export async function provision(source = process.env, lookupOwner = firebaseOwner, openDatabase = ownerDatabase, deadlineMs = 10_000) {
  let stage = 'configuration'
  let proceed: boolean | undefined
  const report = (ok: boolean, code: string) => {
    // The first outcome wins: a later error, deadline or late answer neither logs again nor overrules it (audit PP-1).
    if (proceed === undefined) {
      const blocking = !ok && blocksStartup(code)
      proceed = !blocking
      const entry = JSON.stringify({ event: 'super_admin_provision', ok, stage, code, blocking })
      if (ok) console.info(entry)
      else console.error(entry)
    }
    return proceed
  }
  async function check() {
    try {
      const { APP_MODE, DATABASE_URL, FIREBASE_PROJECT_ID, SUPER_ADMIN_UID, OWNER_UID_REPAIR } = readEnvironment(source)
      if (APP_MODE !== 'foundation' || !DATABASE_URL || !FIREBASE_PROJECT_ID || !SUPER_ADMIN_UID) {
        return report(false, 'CONFIGURATION_INVALID')
      }
      stage = 'firebase_owner_lookup'
      const identity = await lookupOwner(FIREBASE_PROJECT_ID, SUPER_ADMIN_UID)
      if (identity.disabled || !identity.emailVerified || !identity.providerData.some(provider => provider.providerId === 'google.com')) {
        return report(false, 'FIREBASE_OWNER_INELIGIBLE')
      }
      stage = 'postgres_owner_provisioning'
      const db = openDatabase(DATABASE_URL)
      try {
        const result = await provisionVerifiedOwner(db, SUPER_ADMIN_UID, identity.displayName)
        if (result.code !== 'OWNER_UID_MISMATCH' || OWNER_UID_REPAIR !== SUPER_ADMIN_UID) return report(result.ok, result.code)
        stage = 'postgres_owner_repair'
        const repair = await repairOwnerUid(db, SUPER_ADMIN_UID, identity.displayName)
        return report(repair.ok, repair.code)
      } finally {
        await db.$disconnect()
      }
    } catch (error) {
      return report(false, stage === 'configuration' ? 'CONFIGURATION_INVALID' : diagnosticErrorCode(error))
    }
  }
  // The repair stage starts only after a mismatch is found, so a repair cut off by the deadline still blocks startup.
  const timeout = () => report(false, stage === 'postgres_owner_repair' ? 'OWNER_UID_MISMATCH' : 'PROVISION_TIMEOUT')
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(timeout()), deadlineMs) })
  try {
    return await Promise.race([check(), deadline])
  } finally {
    clearTimeout(timer)
  }
}

// import.meta.main needs Node 22.18+ or 24.2+; older runtimes compare the started script instead, so importing never provisions.
if (import.meta.main ?? (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  // Exit explicitly once the log line is flushed: a hung Firebase socket would keep the event loop, and `&&`, waiting.
  void provision().then(proceed => process.stderr.write('', () => process.stdout.write('', () => process.exit(proceed ? 0 : 1))))
}
