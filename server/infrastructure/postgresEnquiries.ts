import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import type { enquiryInput } from '../inquiries.js'
import type { PrismaClient } from '../generated/prisma/client.js'

export function postgresEnquiries(db: PrismaClient) {
  return {
    async create(id: string, fields: z.infer<typeof enquiryInput>) {
      const { phone, location, ...message } = fields
      const normalized = location && Object.values(location).some(Boolean) ? location : undefined
      const inserted = await db.customerEnquiry.createMany({
        data: { id, ...message, phone, location: normalized }, skipDuplicates: true,
      })
      if (inserted.count) return 'created' as const
      const previous = await db.customerEnquiry.findUnique({ where: { id }, select: {
        name: true, email: true, phone: true, subject: true, message: true, location: true,
      } })
      return isDeepStrictEqual(previous, { ...message, phone: phone ?? null, location: normalized ?? null }) ? 'repeat' as const : 'conflict' as const
    },
  }
}
