import { createHash } from 'node:crypto'
import type { Prisma, PrismaClient } from '../generated/prisma/client.js'
import type { OfferAudit, SpecialOffer, SpecialOfferInput, SpecialOfferStore } from '../specialOffers.js'

const imageIdPattern = /^[a-f0-9]{64}$/
const mediaUrl = (id: string | null, published: boolean) =>
  id && imageIdPattern.test(id) ? `/api/v1/${published ? 'special-offer-media' : 'admin/offer-media'}/${id}` : null
const mediaId = (bytes?: Uint8Array | null) =>
  bytes ? createHash('sha256').update(bytes).digest('hex') : null

type OfferRow = {
  id: number
  seedKey: string | null
  kind: string
  title: string
  description: string
  details: string
  basePricePaise: number | null
  discountPercent: number
  imageId: string | null
  imagePath: string | null
  videoId: string | null
  published: boolean
}

const selectOffer = {
  id: true,
  seedKey: true,
  kind: true,
  title: true,
  description: true,
  details: true,
  basePricePaise: true,
  discountPercent: true,
  imageId: true,
  imagePath: true,
  videoId: true,
  published: true,
} as const

// The price a shopper pays for an offer: the storefront shows it and the order route charges it (R19).
export const offerPrice = (basePricePaise: number, discountPercent: number) => Math.round(basePricePaise * (100 - discountPercent) / 100)

function mapOffer(row: OfferRow): SpecialOffer {
  const offerPricePaise = row.basePricePaise === null ? null : offerPrice(row.basePricePaise, row.discountPercent)
  return {
    id: row.id,
    signature: row.seedKey === 'signature-sweets',
    kind: row.kind as SpecialOffer['kind'],
    title: row.title,
    description: row.description,
    details: row.details,
    basePricePaise: row.basePricePaise,
    discountPercent: row.discountPercent,
    offerPricePaise,
    discountPaise: row.basePricePaise === null ? 0 : row.basePricePaise - offerPricePaise!,
    imageUrl: mediaUrl(row.imageId, Boolean(row.published)) ?? row.imagePath,
    videoUrl: mediaUrl(row.videoId, Boolean(row.published)),
    published: row.published,
  }
}

export function foundationSpecialOfferStore(prisma: PrismaClient): SpecialOfferStore {
  async function log(tx: Prisma.TransactionClient, audit: OfferAudit | undefined, action: string, actor: string, id: number) {
    if (audit) await tx.adminAuditEvent.create({ data: { ...audit, action, actor, reference: String(id) } })
  }

  async function saveMedia(tx: Pick<PrismaClient, 'specialOfferMedia'>, ...files: SpecialOfferInput['imageData'][]) {
    for (const file of files) {
      if (!file) continue
      const id = mediaId(file.bytes)!
      await tx.specialOfferMedia.upsert({
        where: { id }, create: { id, mime: file.mime, bytes: file.bytes, cloudUrl: file.cloudUrl },
        update: { cloudUrl: file.cloudUrl },
      })
    }
  }

  async function mediaReferenced(id: string, includeDrafts: boolean) {
    if (!imageIdPattern.test(id)) return false
    return Boolean(await prisma.specialOffer.findFirst({
      where: { archived: false, ...(includeDrafts ? {} : { published: true }), OR: [{ imageId: id }, { videoId: id }] },
      select: { id: true },
    }))
  }

  return {
    async publishedCloudUrl(id) {
      if (!await mediaReferenced(id, false)) return
      return (await prisma.specialOfferMedia.findUnique({ where: { id }, select: { cloudUrl: true } }))?.cloudUrl ?? undefined
    },
    hasPublishedMedia: id => mediaReferenced(id, false),
    async list(includeDrafts = false) {
        const rows = await prisma.specialOffer.findMany({
        where: { archived: false, ...(includeDrafts ? {} : { published: true }) },
        orderBy: [{ kind: 'asc' }, { id: 'asc' }],
        select: selectOffer,
      })
      return rows.map(row => mapOffer(row as OfferRow))
    },
    async get(id) {
        const row = await prisma.specialOffer.findFirst({
        where: { id, archived: false },
        select: selectOffer,
      })
      return row ? mapOffer(row as OfferRow) : undefined
    },
    async create(fields: SpecialOfferInput, actor, audit) {
        if (fields.published && !fields.imageData) return
      return prisma.$transaction(async tx => {
        await saveMedia(tx, fields.imageData, fields.videoData)
        const row = await tx.specialOffer.create({
          data: {
            kind: fields.kind,
            title: fields.title,
            description: fields.description,
            details: fields.details,
            basePricePaise: fields.basePricePaise,
            discountPercent: fields.discountPercent,
            imageId: mediaId(fields.imageData?.bytes),
            videoId: mediaId(fields.videoData?.bytes),
            published: fields.published,
            editedBy: actor,
          },
          select: selectOffer,
        })
        await log(tx, audit, 'Offer created', actor, row.id)
        return mapOffer(row as OfferRow)
      })
    },
    async update(id, fields, actor, audit) {
        return prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "SpecialOffer" WHERE id = ${id} FOR UPDATE`
        const previous = await tx.specialOffer.findFirst({
          where: { id, archived: false },
          select: { imageId: true, imagePath: true, videoId: true },
        })
        if (!previous) return
        const imageId = fields.imageData === undefined ? previous.imageId : mediaId(fields.imageData?.bytes)
        const imagePath = fields.imageData === undefined ? previous.imagePath : null
        const videoId = fields.videoData === undefined ? previous.videoId : mediaId(fields.videoData?.bytes)
        if (fields.published && !imageId && !imagePath) return
        await saveMedia(tx, fields.imageData, fields.videoData)
        const row = await tx.specialOffer.update({
          where: { id },
          data: {
            kind: fields.kind,
            title: fields.title,
            description: fields.description,
            details: fields.details,
            basePricePaise: fields.basePricePaise,
            discountPercent: fields.discountPercent,
            imageId,
            imagePath,
            videoId,
            published: fields.published,
            editedBy: actor,
          },
          select: selectOffer,
        })
        await log(tx, audit, 'Offer edited', actor, row.id)
        return mapOffer(row as OfferRow)
      })
    },
    async archive(id, actor, audit) {
        return prisma.$transaction(async tx => {
        const result = await tx.specialOffer.updateMany({
          where: { id, archived: false },
          data: { archived: true, published: false, editedBy: actor },
        })
        if (result.count) await log(tx, audit, 'Offer archived', actor, id)
        return result.count === 1
      })
    },
    async media(id, includeDrafts = false) {
      if (!await mediaReferenced(id, includeDrafts)) return
      const item = await prisma.specialOfferMedia.findUnique({
        where: { id },
        select: { mime: true, bytes: true },
      })
      return item ? { mime: item.mime, bytes: item.bytes } : undefined
    },
  }
}
