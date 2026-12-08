import { PrismaPg } from '@prisma/adapter-pg'
import { createClient } from 'redis'
import { PrismaClient } from '../generated/prisma/client.js'

export function createFoundation(databaseUrl: string, redisUrl: string, verifyAdminSchema = false) {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: databaseUrl,
      max: 5,
      connectionTimeoutMillis: 1500,
      statement_timeout: 1500,
      query_timeout: 1800,
    }),
  })
  const redis = createClient({ url: redisUrl, disableOfflineQueue: true, socket: {
    connectTimeout: 1500,
    reconnectStrategy: retries => Math.min(250 * 2 ** Math.min(retries, 5), 8000),
  } })
  let redisFailureLogged = false
  redis.on('error', () => {
    if (redisFailureLogged) return
    redisFailureLogged = true
    console.warn(JSON.stringify({ event: 'redis_connection_unavailable' }))
  })
  redis.on('ready', () => {
    redisFailureLogged = false
    console.info(JSON.stringify({ event: 'redis_connection_ready' }))
  })
  void redis.connect().catch(() => { /* Readiness remains unavailable until connected. */ })

  let lastHealth: string | undefined
  async function readiness() {
    const [postgres, cache] = await Promise.allSettled([
      verifyAdminSchema ? prisma.$queryRaw`
        SELECT a."passkeyEpoch", a."sessionVersion", a."isOwner", a."authNotBefore", i."acceptedAt", p."inStock", p."videoObjectKey", o."adminArchivedAt", m."cloudUrl", e."source", l.id, r."checkingUntil", b."version", o."whatsappOptInAt", n."claimToken", n."leaseUntil"
        FROM "Administrator" a, "Product" p, "CommerceOrder" o, "SpecialOfferMedia" m, "CustomerEnquiry" e, "AdminAuditEvent" l, "AdminInvitation" i, "CommerceRefund" r, "AnnouncementBar" b, "CommerceNotification" n
        LIMIT 0`
        : prisma.administrator.findFirst({ select: { id: true, passkeyEpoch: true, sessionVersion: true, authNotBefore: true } }),
      redis.isReady
        ? redis.withCommandOptions({ abortSignal: AbortSignal.timeout(1500) }).ping()
        : Promise.reject(new Error('Redis unavailable')),
    ])
    const postgresReady = postgres.status === 'fulfilled'
    const redisReady = cache.status === 'fulfilled' && cache.value === 'PONG'
    const health = JSON.stringify({ event: 'foundation_readiness', postgresReady, redisReady })
    if (health !== lastHealth) {
      if (postgresReady && redisReady) console.info(health)
      else console.warn(health)
      lastHealth = health
    }
    return postgresReady && redisReady
  }
  async function close() {
    if (redis.isOpen) redis.destroy()
    await prisma.$disconnect()
  }
  return { prisma, redis, readiness, close }
}
