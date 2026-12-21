import { isDeepStrictEqual } from 'node:util'
import type { PublicEnquiry } from '../inquiries.js'
import type { PrismaClient } from '../generated/prisma/client.js'
import { whatsAppMobile } from './whatsapp.js'

// `whatsappRequests`: WhatsApp messages are on, so an opted-in enquiry with an Indian mobile queues "request received".
export function postgresEnquiries(db: PrismaClient, whatsappRequests = false) {
  return {
    create(id: string, fields: PublicEnquiry) {
      const { phone, location, ...message } = fields
      const normalized = location && Object.values(location).some(Boolean) ? location : undefined
      return db.$transaction(async tx => {
        const inserted = await tx.customerEnquiry.createMany({
          data: { id, ...message, phone, location: normalized }, skipDuplicates: true,
        })
        if (inserted.count) {
          if (whatsappRequests && fields.whatsappOptIn && phone && whatsAppMobile(phone)) {
            await tx.$executeRaw`INSERT INTO "EnquiryNotification" ("id", "enquiryId", "state", "attempts", "nextAttemptAt", "createdAt")
              VALUES (gen_random_uuid(), ${id}::uuid, 'QUEUED', 0, now(), now())`
          }
          return 'created' as const
        }
        const previous = await tx.customerEnquiry.findUnique({ where: { id }, select: {
          name: true, email: true, phone: true, subject: true, message: true, location: true, whatsappOptIn: true,
        } })
        return isDeepStrictEqual(previous, { ...message, phone: phone ?? null, location: normalized ?? null }) ? 'repeat' as const : 'conflict' as const
      })
    },
    whatsappQueued: async (id: string) => Boolean(await db.enquiryNotification.count({ where: { enquiryId: id } })),
  }
}
