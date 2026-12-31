import { isDeepStrictEqual } from 'node:util'
import type { PublicEnquiry } from '../inquiries.js'
import type { PrismaClient } from '../generated/prisma/client.js'
import { queueReceipt } from './enquiryEmail.js'
import { whatsAppMobile } from './whatsapp.js'

// `whatsappRequests`: WhatsApp messages are on, so an opted-in enquiry with an Indian mobile queues "request received":
// at most one per phone in 24 hours and 50 a day in all (auditor, 21 Dec). The enquiry is kept either way.
const REQUESTS_PER_DAY = 50
// `receipts`: the customers' emails are on, so a signed-in sender's form also queues a receipt to the account's own address.
export function postgresEnquiries(db: PrismaClient, whatsappRequests = false, receipts = false) {
  return {
    emails: receipts,
    // `uid`: the signed-in sender. An account that can't be read is a guest: the form is kept in any case.
    async create(id: string, fields: PublicEnquiry, uid?: string) {
      const { phone, location, ...message } = fields
      const normalized = location && Object.values(location).some(Boolean) ? location : undefined
      const customer = uid ? await db.customer.findFirst({ where: { firebaseUid: uid, status: 'ACTIVE', erasedAt: null }, select: { id: true } }).catch(() => null) : null
      return db.$transaction(async tx => {
        const inserted = await tx.customerEnquiry.createMany({
          data: { id, ...message, phone, location: normalized, customerId: customer?.id }, skipDuplicates: true,
        })
        if (inserted.count) {
          if (whatsappRequests && fields.whatsappOptIn && phone && whatsAppMobile(phone)) {
            // One lock for both counts, so two forms at once cannot both take the last place.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('sks:enquiry-whatsapp'))`
            await tx.$executeRaw`INSERT INTO "EnquiryNotification" ("id", "enquiryId", "state", "attempts", "nextAttemptAt", "createdAt")
              SELECT gen_random_uuid(), ${id}::uuid, 'QUEUED', 0, now(), now()
              WHERE (SELECT count(*) FROM "EnquiryNotification" WHERE "createdAt" > now() - interval '1 day') < ${REQUESTS_PER_DAY}
                AND NOT EXISTS (SELECT 1 FROM "EnquiryNotification" n JOIN "CustomerEnquiry" e ON e."id" = n."enquiryId"
                  WHERE e."phone" = ${phone} AND n."createdAt" > now() - interval '1 day')`
          }
          if (receipts && customer) await queueReceipt(tx, id, customer.id)
          return 'created' as const
        }
        const previous = await tx.customerEnquiry.findUnique({ where: { id }, select: {
          name: true, email: true, phone: true, subject: true, message: true, location: true, whatsappOptIn: true,
        } })
        return isDeepStrictEqual(previous, { ...message, phone: phone ?? null, location: normalized ?? null }) ? 'repeat' as const : 'conflict' as const
      })
    },
    whatsappQueued: async (id: string) => Boolean(await db.enquiryNotification.count({ where: { enquiryId: id } })),
    emailQueued: async (id: string) => Boolean(await db.enquiryMail.count({ where: { enquiryId: id, kind: 'customer' } })),
  }
}
