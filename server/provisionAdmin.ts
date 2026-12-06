import { applicationDefault, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { pathToFileURL } from 'node:url'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.js'
import { readEnvironment } from './config/environment.js'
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

type OwnerIdentity = { disabled: boolean, emailVerified: boolean, providerData: { providerId: string }[], displayName?: string }
type OwnerDatabase = Pick<PrismaClient, 'administrator' | '$disconnect'>

const firebaseOwner = (projectId: string, uid: string): Promise<OwnerIdentity> =>
  getAuth(initializeApp({ projectId, credential: applicationDefault() })).getUser(uid)
const ownerDatabase = (connectionString: string): OwnerDatabase =>
  new PrismaClient({ adapter: new PrismaPg({ connectionString, connectionTimeoutMillis: 2000 }) })

// Admin rights are read from the database on every request, so this check is a consistency alarm. It stops startup only
// when the owner row contradicts SUPER_ADMIN_UID. OWNER_MISSING fails safe, because owner-only routes then refuse everyone.
const blocksStartup = (code: string) => code === 'OWNER_UID_MISMATCH' || code === 'OWNER_INACTIVE'

// Resolves true when startup may continue.
export async function provision(source = process.env, lookupOwner = firebaseOwner, openDatabase = ownerDatabase, deadlineMs = 10_000) {
  let stage = 'configuration'
  let reported = false
  const report = (ok: boolean, code: string) => {
    const blocking = !ok && blocksStartup(code)
    // The first outcome wins, so a result that arrives after the deadline changes nothing.
    if (!reported) {
      reported = true
      const entry = JSON.stringify({ event: 'super_admin_provision', ok, stage, code, blocking })
      if (ok) console.info(entry)
      else console.error(entry)
    }
    return !blocking
  }
  async function check() {
    try {
      const { APP_MODE, DATABASE_URL, FIREBASE_PROJECT_ID, SUPER_ADMIN_UID } = readEnvironment(source)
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
        return report(result.ok, result.code)
      } finally {
        await db.$disconnect()
      }
    } catch (error) {
      return report(false, stage === 'configuration' ? 'CONFIGURATION_INVALID' : diagnosticErrorCode(error))
    }
  }
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(report(false, 'PROVISION_TIMEOUT')), deadlineMs) })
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
