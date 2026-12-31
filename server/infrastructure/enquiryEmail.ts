import { Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { adminPath } from '../../shared/adminRoute.js'
import { storeEmail } from '../../shared/storeLocation.js'
import { topics } from '../../shared/supportTopics.js'
import { addressed, type CustomerMailConfig, mailable, receiptMail } from './customerEmail.js'
import { emailRound, type OrderEmailConfig, sendOrderEmail } from './orderEmail.js'
import { authBackoffMinutes, backoffMinutes, istTime, type Outcome, requestParameters, REQUEST_TOPICS, SEND_WINDOW_HOURS } from './whatsapp.js'

// One plain email to the shop for each new message from a form (owner, 31 Dec): it only says that a message waits in the admin.
// Nothing typed goes out, and nothing ever goes to the address typed in the form (auditor).
export function enquiryEmail(config: OrderEmailConfig, enquiry: { id: string, subject: string, createdAt: Date }) {
  const topic = enquiryTopic(enquiry)
  return { from: config.from, to: storeEmail, subject: (config.test ? 'TEST: ' : '') + `New message: ${topic} (${enquiry.id.slice(0, 8).toUpperCase()})`,
    text: ['Request number: ' + enquiry.id, 'Topic: ' + topic, 'Came in: ' + istTime(enquiry.createdAt), '',
      'Open the enquiries: ' + new URL(adminPath + '/inquiries', config.ordersPage).href].join('\n') }
}

// requestParameters calls everything it does not know a concern; here only the concern form's own title is one.
function enquiryTopic(enquiry: { id: string, subject: string }) {
  const [, , known] = requestParameters(enquiry)
  return known === REQUEST_TOPICS.concern && enquiry.subject.trim().toLowerCase() !== topics.grievance.title.toLowerCase() ? 'Other' : known
}

type Claimed = { id: string, enquiryId: string, attempts: number, claimToken: string }
// The free Resend plan sends 100 emails a day in all, so many forms can't use up the order emails' share. Each kind has its own
// count, so the shop's emails and the customers' receipts never take each other's place.
const PER_UTC_DAY = 20
const RECEIPTS_PER_CUSTOMER = 5
const today = Prisma.sql`date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`
const oneAtATime = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('sks:enquiry-mail'))`

/** Queues the signed-in sender's receipt in the form's own transaction. A full limit only means no receipt. */
export async function queueReceipt(tx: Prisma.TransactionClient, enquiryId: string, customerId: string) {
  await oneAtATime(tx)
  await tx.$executeRaw`INSERT INTO "EnquiryMail" ("id", "enquiryId", "kind", "nextAttemptAt")
    SELECT gen_random_uuid(), ${enquiryId}::uuid, 'customer', now() FROM "Customer" c
    WHERE c."id" = ${customerId}::uuid AND c."email" IS NOT NULL
      AND (SELECT count(*) FROM "EnquiryMail" WHERE "kind" = 'customer' AND "createdAt" >= ${today}) < ${PER_UTC_DAY}
      AND (SELECT count(*) FROM "EnquiryMail" m JOIN "CustomerEnquiry" e ON e."id" = m."enquiryId"
        WHERE m."kind" = 'customer' AND e."customerId" = c."id" AND m."createdAt" >= ${today}) < ${RECEIPTS_PER_CUSTOMER}`
}

const closed = (enquiry: { createdAt: Date, archivedAt: Date | null } | null): Outcome | undefined => !enquiry || enquiry.archivedAt ? { kind: 'fail', code: 'NOT_ELIGIBLE' }
  : enquiry.createdAt.getTime() <= Date.now() - SEND_WINDOW_HOURS * 60 * 60_000 ? { kind: 'fail', code: 'GAVE_UP' } : undefined

export function enquiryEmailSender(db: PrismaClient, config: OrderEmailConfig, request: typeof fetch = fetch) {
  const enqueue = () => db.$executeRaw`INSERT INTO "EnquiryMail" ("id", "enquiryId", "kind", "nextAttemptAt")
    SELECT gen_random_uuid(), e."id", 'shop', now() FROM "CustomerEnquiry" e
    WHERE e."source" = 'contact' AND e."archivedAt" IS NULL AND e."createdAt" > now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour'
      AND NOT EXISTS (SELECT 1 FROM "EnquiryMail" m WHERE m."enquiryId" = e."id" AND m."kind" = 'shop')
    ON CONFLICT ("enquiryId", "kind") DO NOTHING`
  // Re-read the enquiry, but only what the email needs. An erased one is gone, and its row with it.
  async function attempt(row: Claimed): Promise<Outcome> {
    const enquiry = await db.customerEnquiry.findUnique({ where: { id: row.enquiryId }, select: { id: true, subject: true, createdAt: true, archivedAt: true } })
    return closed(enquiry) ?? sendOrderEmail(config, enquiryEmail(config, enquiry!), row.id, request)
  }
  return { run: () => emailRound('enquiry_mail', { enqueue, attempt, ...outbox(db, 'shop') }) }
}

/** The customers' receipts, queued with their forms. They go to the address the account has at the moment of sending. */
export function receiptSender(db: PrismaClient, config: CustomerMailConfig, request: typeof fetch = fetch) {
  async function attempt(row: Claimed): Promise<Outcome> {
    const enquiry = await db.customerEnquiry.findUnique({ where: { id: row.enquiryId }, select: { id: true, subject: true, createdAt: true, archivedAt: true,
      customer: { select: { name: true, email: true, status: true, erasedAt: true } } } })
    const refused = closed(enquiry)
    if (refused) return refused
    const { customer } = enquiry!
    if (customer?.status !== 'ACTIVE' || customer.erasedAt || !customer.email || !mailable.test(customer.email)) return { kind: 'fail', code: 'NOT_ELIGIBLE' }
    return sendOrderEmail(config, addressed(config, receiptMail(enquiry!, enquiryTopic(enquiry!), customer.name), customer.email), row.id, request)
  }
  return { run: () => emailRound('enquiry_receipt', { enqueue: async () => 0, attempt, ...outbox(db, 'customer') }) }
}

function outbox(db: PrismaClient, kind: 'shop' | 'customer') {
  // As claimNotification, oldest first, while today's sent emails and those on their way are under the limit.
  const claim = () => db.$transaction(async tx => {
    await oneAtATime(tx)
    const [row] = await tx.$queryRaw<Claimed[]>`
      WITH due AS (
        SELECT "id" FROM "EnquiryMail"
        WHERE "kind" = ${kind} AND (("state" = 'QUEUED' AND "nextAttemptAt" <= now()) OR ("state" = 'SENDING' AND "leaseUntil" < now()))
          AND (SELECT count(*) FROM "EnquiryMail" WHERE "kind" = ${kind} AND (("state" = 'SENDING' AND "leaseUntil" >= now())
            OR ("state" = 'SENT' AND "sentAt" >= ${today}))) < ${PER_UTC_DAY}
        ORDER BY "nextAttemptAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE "EnquiryMail" AS m
      SET "state" = 'SENDING', "leaseUntil" = now() + interval '2 minutes', "claimToken" = gen_random_uuid(), "attempts" = m."attempts" + 1
      FROM due WHERE m."id" = due."id"
      RETURNING m."id", m."enquiryId", m."attempts", m."claimToken"::text AS "claimToken"`
    return row
  })

  // Fenced by the claim token. No limit on tries: the 24 hours above end them.
  const record = (row: Claimed, outcome: Outcome) => {
    const sent = outcome.kind === 'sent'
    const minutes = outcome.kind === 'retry' ? backoffMinutes[Math.min(row.attempts, backoffMinutes.length) - 1] : authBackoffMinutes
    return db.$queryRaw<{ state: string }[]>`UPDATE "EnquiryMail" SET "state" = ${sent ? 'SENT' : outcome.kind === 'fail' ? 'FAILED' : 'QUEUED'},
      "lastError" = ${sent ? null : outcome.code}, "providerMessageId" = ${sent ? outcome.id : null}, "sentAt" = CASE WHEN ${sent} THEN now() END,
      "attempts" = "attempts" - ${outcome.kind === 'auth' ? 1 : 0}, "leaseUntil" = NULL, "nextAttemptAt" = now() + ${minutes}::int * interval '1 minute'
      WHERE "id" = ${row.id}::uuid AND "claimToken" = ${row.claimToken}::uuid RETURNING "state"`
  }

  return { claim, record }
}
