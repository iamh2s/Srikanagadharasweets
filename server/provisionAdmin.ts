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

async function provision() {
  let stage = 'configuration'
  const report = (ok: boolean, code: string) => {
    const entry = JSON.stringify({ event: 'super_admin_provision', ok, stage, code })
    if (ok) console.info(entry)
    else console.error(entry)
    return ok
  }
  try {
    const { APP_MODE, DATABASE_URL, FIREBASE_PROJECT_ID, SUPER_ADMIN_UID } = readEnvironment()
    if (APP_MODE !== 'foundation' || !DATABASE_URL || !FIREBASE_PROJECT_ID || !SUPER_ADMIN_UID) {
      return report(false, 'CONFIGURATION_INVALID')
    }
    stage = 'firebase_owner_lookup'
    const auth = getAuth(initializeApp({ projectId: FIREBASE_PROJECT_ID, credential: applicationDefault() }))
    const identity = await auth.getUser(SUPER_ADMIN_UID)
    if (identity.disabled || !identity.emailVerified || !identity.providerData.some(provider => provider.providerId === 'google.com')) {
      return report(false, 'FIREBASE_OWNER_INELIGIBLE')
    }
    stage = 'postgres_owner_provisioning'
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 }) })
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

// import.meta.main needs Node 22.18+ or 24.2+; older runtimes compare the started script instead, so importing never provisions.
if (import.meta.main ?? (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  void provision().then(ok => { if (!ok) process.exitCode = 1 })
}
