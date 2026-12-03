import { applicationDefault, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { PrismaPg } from '@prisma/adapter-pg'
import { createClient } from 'redis'
import { readEnvironment } from './config/environment.js'
import { PrismaClient } from './generated/prisma/client.js'
import { adminMappingStatus } from './infrastructure/firebaseIdentity.js'
import { passkeyGrantKey } from './security/adminPasskeys.js'

async function operate() {
  const command = process.argv[2]
  const { APP_MODE, DATABASE_URL, REDIS_URL, FIREBASE_PROJECT_ID, SUPER_ADMIN_UID, AUTH_ORIGIN } = readEnvironment()
  const approval = process.env.ADMIN_PASSKEY_APPROVAL_SHA256 ?? ''
  if (APP_MODE !== 'foundation' || !DATABASE_URL || !REDIS_URL || !AUTH_ORIGIN ||
      !FIREBASE_PROJECT_ID || !SUPER_ADMIN_UID ||
      (command !== 'revoke-all' && (command !== 'approve' || !/^[a-f0-9]{64}$/.test(approval)))) throw new Error('Invalid configuration')
  const auth = getAuth(initializeApp({ projectId: FIREBASE_PROJECT_ID, credential: applicationDefault() }))
  const owner = await auth.getUser(SUPER_ADMIN_UID)
  if (owner.disabled || !owner.emailVerified || !owner.providerData.some(provider => provider.providerId === 'google.com')) throw new Error('Owner unavailable')
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 }) })
  const redis = createClient({ url: REDIS_URL, socket: { connectTimeout: 2000, reconnectStrategy: false } })
  redis.on('error', () => {})
  try {
    if (await adminMappingStatus(prisma, SUPER_ADMIN_UID, SUPER_ADMIN_UID) !== 'active') throw new Error('Administrator unavailable')
    if (command === 'revoke-all') {
      await prisma.$transaction(async tx => {
        await tx.administrator.update({ where: { firebaseUid: SUPER_ADMIN_UID }, data: { passkeyEpoch: { increment: 1 } } })
        await tx.adminPasskey.updateMany({ where: { adminUid: SUPER_ADMIN_UID, revokedAt: null }, data: { revokedAt: new Date() } })
      })
      console.info('Administrator passkeys and associated sessions revoked.')
      return
    }
    await redis.connect()
    const row = await prisma.administrator.findUniqueOrThrow({ where: { firebaseUid: SUPER_ADMIN_UID }, select: { passkeyEpoch: true } })
    const grant = passkeyGrantKey(SUPER_ADMIN_UID, AUTH_ORIGIN, approval)
    const allowed = await redis.eval(
      "if redis.call('SET',KEYS[2],'1','EX',86400,'NX') then redis.call('SET',KEYS[1],ARGV[1],'EX',600); return 1 end; return 0",
      { keys: [grant, grant + ':issued'], arguments: [String(row.passkeyEpoch)] },
    )
    if (allowed !== 1) throw new Error('Approval already issued')
    console.info('One-time administrator passkey approval issued for ten minutes.')
  } finally {
    if (redis.isOpen) redis.destroy()
    await prisma.$disconnect()
  }
}

const deadline = setTimeout(() => {
  console.error('Administrator passkey operation timed out.')
  process.exit(1)
}, 15000)
void operate().catch(() => {
  console.error('Administrator passkey operation failed. Check the identity, datastore and operation.')
  process.exitCode = 1
}).finally(() => clearTimeout(deadline))
