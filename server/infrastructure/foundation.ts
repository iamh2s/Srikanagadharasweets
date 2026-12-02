import { PrismaPg } from '@prisma/adapter-pg'
import { createClient } from 'redis'
import { PrismaClient } from '../generated/prisma/client.js'

export function createFoundation(databaseUrl: string, redisUrl: string) {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: databaseUrl,
      max: 5,
      connectionTimeoutMillis: 1500,
      statement_timeout: 1500,
      query_timeout: 1800,
    }),
  })
  const redis = createClient({ url: redisUrl, disableOfflineQueue: true, socket: { connectTimeout: 1500 } })
  redis.on('error', () => { /* Readiness reports only availability. */ })
  void redis.connect().catch(() => { /* A failed connection leaves readiness unavailable. */ })

  async function readiness() {
    const [postgres, cache] = await Promise.allSettled([
      prisma.administrator.findFirst({ select: { id: true } }),
      redis.isReady
        ? redis.withCommandOptions({ abortSignal: AbortSignal.timeout(1500) }).ping()
        : Promise.reject(new Error('Redis unavailable')),
    ])
    return postgres.status === 'fulfilled' && cache.status === 'fulfilled' && cache.value === 'PONG'
  }
  async function close() {
    if (redis.isOpen) redis.destroy()
    await prisma.$disconnect()
  }
  return { prisma, redis, readiness, close }
}
