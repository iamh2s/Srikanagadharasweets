import { createHash } from 'node:crypto'
import type { PrismaClient } from '../generated/prisma/client.js'
import { defaultOfferImages, signatureSweetsOffer, starterComboOffers } from '../../shared/catalog.js'
import type { SpecialOffer, SpecialOfferInput, SpecialOfferStore } from '../specialOffers.js'

const imageIdPattern = /^[a-f0-9]{64}$/
const mediaUrl = (id: string | null, published: boolean) =>
  id && imageIdPattern.test(id) ? `/api/v1/${published ? 'special-offer-media' : 'admin/offer-media'}/${id}` : null
const mediaId = (bytes?: Uint8Array | null) =>
  bytes ? createHash('sha256').update(bytes).digest('hex') : null

type OfferRow = {
  id: number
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

function mapOffer(row: OfferRow): SpecialOffer {
  const offerPricePaise = row.basePricePaise === null
    ? null
    : Math.round(row.basePricePaise * (100 - row.discountPercent) / 100)
  return {
    id: row.id,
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
  let seeds: Promise<void> | undefined
  function ensureSeeds() {
    if (!seeds) {
      seeds = prisma.specialOffer.createMany({
        data: [
          {
            seedKey: 'signature-sweets',
            kind: 'special',
            title: signatureSweetsOffer.title,
            description: signatureSweetsOffer.subtitle,
            details: signatureSweetsOffer.products.join('\n'),
            basePricePaise: signatureSweetsOffer.price * 100,
            imagePath: defaultOfferImages['signature-sweets'],
            published: true,
          },
          {
            seedKey: 'custom-combo',
            kind: 'combo',
            title: 'Plan a custom combo',
            description: 'Choose a thoughtful mix of sweets for your celebration or gathering.',
            details: 'Share the occasion, number of boxes and sweets you have in mind. We will confirm availability and pricing.',
            basePricePaise: null,
            imagePath: defaultOfferImages['custom-combo'],
            published: true,
          },
          ...starterComboOffers.map(offer => ({
            ...offer,
            kind: 'combo',
            imagePath: defaultOfferImages[offer.seedKey],
            published: true,
          })),
        ],
        skipDuplicates: true,
      }).then(async () => {
        await prisma.$transaction(Object.entries(defaultOfferImages).map(([seedKey, imagePath]) =>
          prisma.specialOffer.updateMany({
            where: { seedKey, imagePath: '/brand/homegift.webp', imageId: null, archived: false },
            data: { imagePath },
          }),
        ))
      }).catch(error => {
        seeds = undefined
        throw error
      })
    }
    return seeds
  }

  async function saveMedia(tx: Pick<PrismaClient, 'specialOfferMedia'>, image?: Uint8Array | null, imageMime?: string, video?: Uint8Array | null, videoMime?: string) {
    if (image && imageMime) {
      const id = mediaId(image)!
      await tx.specialOfferMedia.upsert({
        where: { id },
        create: { id, mime: imageMime, bytes: Buffer.from(image) },
        update: {},
      })
    }
    if (video && videoMime) {
      const id = mediaId(video)!
      await tx.specialOfferMedia.upsert({
        where: { id },
        create: { id, mime: videoMime, bytes: Buffer.from(video) },
        update: {},
      })
    }
  }

  async function mediaReferenced(id: string, includeDrafts: boolean) {
    if (!imageIdPattern.test(id)) return false
    await ensureSeeds()
    return Boolean(await prisma.specialOffer.findFirst({
      where: { archived: false, ...(includeDrafts ? {} : { published: true }), OR: [{ imageId: id }, { videoId: id }] },
      select: { id: true },
    }))
  }

  return {
    hasPublishedMedia: id => mediaReferenced(id, false),
    async list(includeDrafts = false) {
      await ensureSeeds()
      const rows = await prisma.specialOffer.findMany({
        where: { archived: false, ...(includeDrafts ? {} : { published: true }) },
        orderBy: [{ kind: 'asc' }, { id: 'asc' }],
        select: selectOffer,
      })
      return rows.map(row => mapOffer(row as OfferRow))
    },
    async get(id) {
      await ensureSeeds()
      const row = await prisma.specialOffer.findFirst({
        where: { id, archived: false },
        select: selectOffer,
      })
      return row ? mapOffer(row as OfferRow) : undefined
    },
    async create(fields: SpecialOfferInput, actor) {
      await ensureSeeds()
      if (fields.published && !fields.imageData) return
      return prisma.$transaction(async tx => {
        await saveMedia(tx, fields.imageData?.bytes, fields.imageData?.mime, fields.videoData?.bytes, fields.videoData?.mime)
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
        return mapOffer(row as OfferRow)
      })
    },
    async update(id, fields, actor) {
      await ensureSeeds()
      return prisma.$transaction(async tx => {
        const previous = await tx.specialOffer.findFirst({
          where: { id, archived: false },
          select: { imageId: true, imagePath: true, videoId: true },
        })
        if (!previous) return
        const imageId = fields.imageData === undefined ? previous.imageId : mediaId(fields.imageData?.bytes)
        const imagePath = fields.imageData === undefined ? previous.imagePath : null
        const videoId = fields.videoData === undefined ? previous.videoId : mediaId(fields.videoData?.bytes)
        if (fields.published && !imageId && !imagePath) return
        await saveMedia(tx, fields.imageData?.bytes, fields.imageData?.mime, fields.videoData?.bytes, fields.videoData?.mime)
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
        return mapOffer(row as OfferRow)
      })
    },
    async archive(id, actor) {
      await ensureSeeds()
      const result = await prisma.specialOffer.updateMany({
        where: { id, archived: false },
        data: { archived: true, published: false, editedBy: actor },
      })
      return result.count === 1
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
