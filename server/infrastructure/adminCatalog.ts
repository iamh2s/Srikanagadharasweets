import { Router, json, type Request, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { catalogSlug } from '../../shared/catalogSlug.js'
import { productFields } from '../catalogDatabase.js'
import { type Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { adminMedia } from './adminMedia.js'

const categoryInput = z.strictObject({ name: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/) })
const stages = [['250g', 250], ['500g', 500], ['1kg', 1000]] as const
const shape = {
  category: { select: { name: true, slug: true } },
  media: { where: { sortOrder: 0 }, select: { objectKey: true } },
  variants: { where: { weightGrams: { in: stages.map(([, grams]) => grams) } } },
} satisfies Prisma.ProductInclude

export const managementJson = json({ limit: '27mb', inflate: false })
export const strongId = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().int().max(2_147_483_647))
export const identifier = z.uuid()
export const noStore: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  next()
}

export function adminFailure(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({ error: { code, message }, requestId: res.locals.requestId })
}

export function recordAction(tx: Prisma.TransactionClient, res: Response, action: string, reference?: string, detail?: string) {
  return tx.adminAuditEvent.create({ data: { actor: res.locals.adminUid, requestId: res.locals.requestId, action, reference, detail } })
}

function product(row: Prisma.ProductGetPayload<{ include: typeof shape }>) {
  return {
    id: row.id, name: row.name, slug: row.slug, category: row.category.name, categorySlug: row.category.slug,
    description: row.description, bestSeller: row.featured, inStock: row.inStock,
    active: row.active, image: row.media[0]?.objectKey ?? '', videoUrl: row.videoObjectKey,
    variants: stages.flatMap(([weight, grams]) => {
      const variant = row.variants.find(item => item.weightGrams === grams)
      return variant ? [{ sku: variant.sku, weight, pricePaise: variant.pricePaise }] : []
    }),
  }
}

export async function recheckAdmin(authorize: RequestHandler, req: Request, res: Response) {
  let approved = false
  await authorize(req, res, error => {
    if (error) throw error
    approved = true
  })
  return approved
}

export function adminCatalog(db: PrismaClient, media: ReturnType<typeof adminMedia>, authorize: RequestHandler) {
  const router = Router()

  router.get('/products', async (req, res) => {
    const query = z.strictObject({
      cursor: strongId.optional(), q: z.string().trim().max(80).optional(),
      category: z.string().trim().max(120).optional(), archived: z.enum(['0', '1']).optional(),
    }).safeParse(req.query)
    if (!query.success) return adminFailure(res, 400, 'INVALID_QUERY', 'Check the catalog filters.')
    const { cursor, q, category, archived } = query.data
    const rows = await db.product.findMany({
      where: { active: archived !== '1', ...(cursor && { id: { gt: cursor } }),
        ...(q && { name: { contains: q.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' } }),
        ...(category && { category: { slug: category } }) },
      include: shape, orderBy: { id: 'asc' }, take: 51,
    })
    res.json({ data: rows.slice(0, 50).map(product), nextCursor: rows.length > 50 ? String(rows[49].id) : null })
  })

  router.get('/categories', async (_req, res) => {
    res.json({ data: await db.category.findMany({
      where: { active: true }, orderBy: { id: 'asc' }, select: { name: true, slug: true },
    }) })
  })

  router.post('/categories', json({ limit: '1kb', inflate: false }), async (req, res) => {
    const body = categoryInput.safeParse(req.body)
    const slug = body.success ? catalogSlug(body.data.name) : ''
    if (!body.success || !slug) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a valid category name.')
    const { name } = body.data
    const data = await db.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE "Category" IN SHARE ROW EXCLUSIVE MODE`
      if (await tx.category.findFirst({ where: { OR: [{ slug }, { name: { equals: name, mode: 'insensitive' } }] } })) return
      await tx.category.create({ data: { name, slug } })
      await recordAction(tx, res, 'Category created', slug)
      return { name, slug }
    })
    if (!data) return adminFailure(res, 409, 'CATEGORY_EXISTS', 'Choose a different category name.')
    res.status(201).json({ data })
  })

  router.patch('/categories/:slug', json({ limit: '1kb', inflate: false }), async (req, res) => {
    const body = categoryInput.safeParse(req.body)
    if (!body.success || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(req.params.slug) || req.params.slug.length > 120) {
      return adminFailure(res, 400, 'INVALID_INPUT', 'Use a valid category and name.')
    }
    const slug = req.params.slug
    const result = await db.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE "Category" IN SHARE ROW EXCLUSIVE MODE`
      if (await tx.category.findFirst({ where: { slug: { not: slug }, name: { equals: body.data.name, mode: 'insensitive' } } })) {
        return 'duplicate'
      }
      const updated = await tx.category.updateMany({ where: { slug, active: true }, data: body.data })
      if (!updated.count) return 'missing'
      await recordAction(tx, res, 'Category edited', slug.slice(0, 80))
      return 'updated'
    })
    if (result === 'duplicate') return adminFailure(res, 409, 'CATEGORY_EXISTS', 'Choose a different category name.')
    if (result === 'missing') return adminFailure(res, 404, 'NOT_FOUND', 'Category unavailable.')
    res.json({ data: { slug, name: body.data.name } })
  })

  async function save(req: Request, res: Response) {
    const id = strongId.optional().safeParse(req.params.id)
    const fields = await productFields(req.body, name => Boolean(name.trim()))
    if (!id.success || !fields?.description) return adminFailure(res, 400, 'INVALID_INPUT', 'Check the product fields and media.')
    const category = await db.category.findFirst({ where: { name: fields.category, active: true }, select: { id: true } })
    if (!category) return adminFailure(res, 400, 'INVALID_CATEGORY', 'Choose an active catalog category.')
    const slug = catalogSlug(fields.name)
    if (!id.data && (!slug || slug.length > 120 || !(fields.image || fields.upload))) {
      return adminFailure(res, 400, 'INVALID_INPUT', 'Provide a product name and cover image.')
    }
    const current = id.data ? await db.product.findFirst({ where: { id: id.data, active: true }, include: shape }) : null
    if (id.data && !current) return adminFailure(res, 404, 'NOT_FOUND', 'Product unavailable.')
    const image = fields.upload || (fields.image && fields.image !== current?.media[0]?.objectKey)
      ? await media.image(fields.upload, fields.image) : undefined
    const videoObjectKey = fields.videoUpload ? await media.save(fields.videoUpload) : fields.videoUpload
    if ((image || fields.videoUpload) && !await recheckAdmin(authorize, req, res)) return
    try {
      const result = await db.$transaction(async tx => {
        if (current) {
          const locked = await tx.product.updateMany({
            where: { id: current.id, active: true, updatedAt: current.updatedAt },
            data: { name: fields.name, description: fields.description!, categoryId: category.id,
              featured: fields.bestSeller, inStock: fields.inStock, videoObjectKey },
          })
          if (!locked.count) return
        }
        const productId = current?.id ?? (await tx.product.create({ data: {
          slug, name: fields.name, description: fields.description!, categoryId: category.id,
          featured: fields.bestSeller, inStock: fields.inStock, videoObjectKey,
        }, select: { id: true } })).id
        for (const [weight, weightGrams] of stages) {
          const pricePaise = fields.pricePaise[weight]
          await tx.productVariant.upsert({
            where: { productId_weightGrams: { productId, weightGrams } },
            update: { pricePaise }, create: { productId, weightGrams, pricePaise, sku: 'KS-' + productId + '-' + weight },
          })
        }
        if (image) await tx.productMedia.upsert({
          where: { productId_sortOrder: { productId, sortOrder: 0 } },
          update: { objectKey: image }, create: { productId, sortOrder: 0, objectKey: image },
        })
        const changedPrices = current && stages.some(([weight, grams]) =>
          current.variants.find(variant => variant.weightGrams === grams)?.pricePaise !== fields.pricePaise[weight])
        await recordAction(tx, res, current ? 'Product edited' : 'Product created', String(productId),
          changedPrices ? 'Variant prices updated' : undefined)
        return tx.product.findUniqueOrThrow({ where: { id: productId }, include: shape })
      })
      if (!result) return adminFailure(res, 409, 'PRODUCT_CHANGED', 'Reload this product before saving again.')
      res.status(current ? 200 : 201).json({ data: product(result) })
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') return adminFailure(res, 409, 'PRODUCT_EXISTS', 'The product URL or SKU is already used.')
      throw error
    }
  }

  router.post('/products', managementJson, save)
  router.patch('/products/:id', managementJson, save)

  function setActive(active: boolean): RequestHandler {
    return async (req, res) => {
      const id = strongId.safeParse(req.params.id)
      if (!id.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a valid product reference.')
      const changed = await db.$transaction(async tx => {
        const updated = await tx.product.updateMany({ where: { id: id.data, active: !active }, data: { active } })
        if (updated.count) await recordAction(tx, res, active ? 'Product restored' : 'Product archived', String(id.data))
        return Boolean(updated.count)
      })
      if (!changed) return adminFailure(res, 404, 'NOT_FOUND', 'Product unavailable.')
      res.sendStatus(204)
    }
  }
  router.delete('/products/:id', setActive(false))
  router.post('/products/:id/restore', setActive(true))
  return router
}
