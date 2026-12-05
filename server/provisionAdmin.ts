import { applicationDefault, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.js'
import { readEnvironment } from './config/environment.js'

async function provision() {
  const settings = readEnvironment()
  const { DATABASE_URL, FIREBASE_PROJECT_ID, SUPER_ADMIN_UID } = settings
  if (settings.APP_MODE !== 'foundation' || !DATABASE_URL || !FIREBASE_PROJECT_ID || !SUPER_ADMIN_UID) {
    throw new Error('Foundation identity configuration is required.')
  }
  const auth = getAuth(initializeApp({ projectId: FIREBASE_PROJECT_ID, credential: applicationDefault() }))
  const identity = await auth.getUser(SUPER_ADMIN_UID)
  if (identity.disabled || !identity.emailVerified || !identity.providerData.some(provider => provider.providerId === 'google.com')) {
    throw new Error('The intended Super Admin needs an active, verified Google identity.')
  }
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 }) })
  try {
    const account = await db.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE "Administrator" IN SHARE ROW EXCLUSIVE MODE`
      const owner = await tx.administrator.findFirst({ where: { isOwner: true } })
      return owner ?? tx.administrator.create({ data: { firebaseUid: SUPER_ADMIN_UID, isOwner: true,
        displayName: identity.displayName?.slice(0, 120) } })
    })
    if (account?.firebaseUid !== SUPER_ADMIN_UID || !account.active || account.revokedAt || account.role !== 'SUPER_ADMIN') {
      throw new Error('Existing Super Admin cannot be replaced or reactivated by this command.')
    }
    console.log('The original Super Admin is provisioned.')
  } finally { await db.$disconnect() }
}

void provision().catch(() => {
  console.error('Super Admin provisioning failed. Check the test identity and database configuration.')
  process.exitCode = 1
})
