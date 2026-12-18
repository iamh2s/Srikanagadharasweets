import { setTimeout } from 'node:timers/promises'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.js'
import { paymentModeOf, readEnvironment } from './config/environment.js'
import { createCommercePaymentService } from './infrastructure/commercePayments.js'

async function run() {
  const env = readEnvironment()
  const mode = env.PAYMENT_TEST_DATA === '1' ? 'test' : paymentModeOf(env)
  // A disabled checkout is not a failure (payments-golive-spec §3.4); closing still has payments in flight, so it runs.
  if (!mode) return console.log('payment_reconcile skipped mode=off')
  const db = new PrismaClient({ adapter: new PrismaPg({
    connectionString: env.DATABASE_URL, max: 3, connectionTimeoutMillis: 1500, statement_timeout: 3000,
  }) })
  // --once runs one tick and exits, for a timer-started unit that must see setting changes on its next start.
  const once = process.argv.includes('--once')
  const worker = createCommercePaymentService(db, { keyId: env.RAZORPAY_KEY_ID!, keySecret: env.RAZORPAY_KEY_SECRET!, mode })
  const shutdown = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => shutdown.abort())
  try {
    while (!shutdown.signal.aborted) {
      try {
        const counts = await worker.reconcileDue()
        console.log(JSON.stringify({ event: 'payment_reconcile_tick', ...counts }))
        // Every check failing means Razorpay is unreachable: the unit shows it as failed until a pass gets through.
        if (once && counts.checked > 0 && counts.failed === counts.checked) process.exitCode = 1
      } catch {
        console.error(JSON.stringify({ event: 'payment_reconcile_unavailable' }))
        if (once) process.exitCode = 1
      }
      if (once) break
      await setTimeout(60_000, undefined, { signal: shutdown.signal }).catch(error => {
        if (!shutdown.signal.aborted) throw error
      })
    }
  } finally { await db.$disconnect() }
}

void run().catch(() => {
  console.error(JSON.stringify({ event: 'payment_reconcile_start_failed' }))
  process.exitCode = 1
})
