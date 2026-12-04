import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { PrismaPg } from '@prisma/adapter-pg'
import { z } from 'zod'
import { PrismaClient } from './generated/prisma/client.js'
import { approvedCloudinaryUrl } from './infrastructure/adminMedia.js'

const origin = 'https://srikanagadharasweets.vercel.app'
const slug = z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const id = z.number().int().positive().max(2_147_483_646)
const variants = z.array(z.object({
  sku: z.string().min(1).max(64), weight: z.enum(['250g', '500g', '1kg']),
  pricePaise: z.number().int().min(1).max(2_147_483_647),
})).length(3).refine(rows => new Set(rows.map(row => row.weight)).size === 3)
const snapshotShape = z.object({
  source: z.literal(origin),
  categories: z.array(z.object({ name: z.string().min(1).max(120), slug })).min(1).max(500),
  products: z.array(z.object({
    id, slug, name: z.string().min(1).max(120), category: z.string().min(1).max(120), categorySlug: slug,
    description: z.string().min(1).max(1200), image: z.string().max(1024), videoUrl: z.string().max(1024).nullish(),
    bestSeller: z.boolean(), inStock: z.boolean().optional(), variants,
  })).min(1).max(1000),
})
const weights = { '250g': 250, '500g': 500, '1kg': 1000 }

export async function capture() {
  const request = async (path: string) => {
    const res = await fetch(origin + '/api/v1/' + path, { redirect: 'error', signal: AbortSignal.timeout(30_000) })
    if (!res.ok) throw new Error('Authoritative catalog API returned HTTP ' + res.status)
    return res.json()
  }
  const categories = (await request('categories')).data
  const products = []
  let cursor = ''
  for (let page = 0; page < 21; page++) {
    const result = await request('products?limit=50' + (cursor ? '&cursor=' + cursor : ''))
    if (!Array.isArray(result.data)) throw new Error('Invalid catalog page.')
    products.push(...result.data)
    if (result.nextCursor === null) return snapshotShape.parse({ source: origin, categories, products })
    if (typeof result.nextCursor !== 'string' || !/^[1-9]\d{0,9}$/.test(result.nextCursor) ||
      Number(result.nextCursor) <= Number(cursor)) throw new Error('Invalid upstream cursor.')
    cursor = result.nextCursor
  }
  throw new Error('Catalog exceeded the snapshot limit.')
}

export async function reconcileCatalog(db: PrismaClient, input: unknown, cloud: string, apply = false) {
  const snapshot = snapshotShape.parse(input)
  const categories = new Map(snapshot.categories.map(row => [row.slug, row.name]))
  const ids = new Set(snapshot.products.map(row => row.id))
  const slugs = new Set(snapshot.products.map(row => row.slug))
  const skus = new Set(snapshot.products.flatMap(row => row.variants.map(variant => variant.sku)))
  if (categories.size !== snapshot.categories.length || ids.size !== snapshot.products.length || slugs.size !== ids.size || skus.size !== ids.size * 3) {
    throw new Error('Duplicate identifiers in the snapshot.')
  }

  const products = snapshot.products.map(row => {
    const image = approvedCloudinaryUrl(row.image, 'image', cloud)
    const video = row.videoUrl && approvedCloudinaryUrl(row.videoUrl, 'video', cloud)
    if (!image || (row.videoUrl && !video)) throw new Error('Review unresolved production media for product ' + row.id)
    if (categories.get(row.categorySlug) !== row.category) throw new Error('Category mismatch for product ' + row.id)
    return { row, image, video: video || null }
  })

  return db.$transaction(async tx => {
    if (apply) await tx.$executeRaw`LOCK TABLE "Category", "Product", "ProductVariant", "ProductMedia" IN SHARE ROW EXCLUSIVE MODE`
    const existing = await tx.product.findMany({ include: { category: true, variants: true, media: true } })
    const savedCategories = await tx.category.findMany()
    const conflicts: { target: string; fields: string[] }[] = []
    const missingCategories = snapshot.categories.filter(row => !savedCategories.some(item => item.slug === row.slug))
    for (const item of savedCategories) {
      if (!categories.has(item.slug)) conflicts.push({ target: 'category ' + item.slug, fields: ['additional category'] })
      else if (categories.get(item.slug) !== item.name || !item.active) conflicts.push({ target: 'category ' + item.slug, fields: ['name or active status'] })
    }
    for (const row of existing) if (!ids.has(row.id)) conflicts.push({ target: 'product ' + row.id, fields: ['additional product'] })
    const missing = products.filter(({ row }) => !existing.some(item => item.id === row.id))
    for (const { row, image, video } of products) {
      const current = existing.find(item => item.id === row.id)
      if (!current) continue
      const differences = [
        current.slug !== row.slug && 'slug', current.name !== row.name && 'name', current.description !== row.description && 'description',
        current.category.slug !== row.categorySlug && 'category', !current.active && 'active',
        current.featured !== row.bestSeller && 'bestseller', current.inStock !== (row.inStock ?? true) && 'inStock',
        (current.media.length !== 1 || current.media[0]?.sortOrder !== 0 ||
          approvedCloudinaryUrl(current.media[0]?.objectKey ?? '', 'image', cloud) !== image) && 'image',
        (current.videoObjectKey?.length ? approvedCloudinaryUrl(current.videoObjectKey, 'video', cloud) : null) !== video && 'video',
        (current.variants.length !== 3 || row.variants.some(variant => !current.variants.some(item =>
          item.active && item.sku === variant.sku && item.weightGrams === weights[variant.weight] && item.pricePaise === variant.pricePaise))) && 'variants',
      ].filter((value): value is string => Boolean(value))
      if (differences.length) conflicts.push({ target: 'product ' + row.id, fields: differences })
    }
    const summary = { products: products.length, variants: skus.size, categories: categories.size,
      matchedProducts: products.length - missing.length - conflicts.filter(item => item.target.startsWith('product ') &&
        !item.fields.includes('additional product')).length, missingProducts: missing.length, missingCategories: missingCategories.length, conflicts, applied: false }
    if (!apply || conflicts.length) return summary
    const categoryIds = new Map(savedCategories.map(row => [row.slug, row.id]))
    for (const row of missingCategories) {
      const created = await tx.category.create({ data: row })
      categoryIds.set(row.slug, created.id)
    }
    for (const { row, image, video } of missing) {
      await tx.product.create({ data: {
        id: row.id, name: row.name, slug: row.slug, categoryId: categoryIds.get(row.categorySlug)!,
        description: row.description, featured: row.bestSeller, inStock: row.inStock, videoObjectKey: video,
        variants: { create: row.variants.map(variant => ({ sku: variant.sku, pricePaise: variant.pricePaise, weightGrams: weights[variant.weight] })) },
        media: { create: { objectKey: image, sortOrder: 0 } },
      } })
    }
    if (missing.length) await tx.$executeRaw`DO $sequence$
      DECLARE next_id bigint;
      BEGIN
        SELECT GREATEST(MAX("id")::bigint + 1,
          (SELECT last_value + CASE WHEN is_called THEN 1 ELSE 0 END FROM "Product_id_seq"))
        INTO next_id FROM "Product";
        EXECUTE format('ALTER SEQUENCE "Product_id_seq" RESTART WITH %s', next_id);
      END $sequence$`
    return { ...summary, applied: true }
  }, { isolationLevel: apply ? 'ReadCommitted' : 'RepeatableRead', timeout: 45_000 })
}

async function main() {
  const { values } = parseArgs({ options: {
    capture: { type: 'string' }, snapshot: { type: 'string' }, 'confirm-sha256': { type: 'string' },
  } })
  if (values.capture && !values.snapshot && !values['confirm-sha256']) {
    const snapshot = await capture()
    await writeFile(values.capture, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' })
    console.log(JSON.stringify({ products: snapshot.products.length, variants: snapshot.products.length * 3, categories: snapshot.categories.length }))
    return
  }
  if (!values.snapshot || values.capture) throw new Error('Use --capture PATH or --snapshot PATH.')
  const bytes = await readFile(values.snapshot)
  if (bytes.length > 4 * 1024 * 1024) throw new Error('Snapshot too large.')
  const digest = createHash('sha256').update(bytes).digest('hex')
  const apply = values['confirm-sha256'] !== undefined
  if (apply && values['confirm-sha256'] !== digest) throw new Error('Approved snapshot hash does not match.')
  const connectionString = process.env.CATALOG_RECONCILE_DATABASE_URL
  const cloud = process.env.CLOUDINARY_CLOUD_NAME
  if (!connectionString || !cloud) throw new Error('Configure the catalog reconciliation connection and approved Cloudinary cloud.')
  const destination = new URL(connectionString)
  const modes = destination.searchParams.getAll('sslmode')
  if (!['postgres:', 'postgresql:'].includes(destination.protocol) || modes.length > 1 ||
      destination.searchParams.has('uselibpqcompat')) throw new Error('Invalid catalog database connection settings.')
  if (apply && !['localhost', '127.0.0.1'].includes(destination.hostname) && modes[0] !== 'verify-full') {
    throw new Error('Remote catalog writes require sslmode=verify-full.')
  }
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  try {
    const summary = await reconcileCatalog(db, JSON.parse(bytes.toString('utf8')), cloud, apply)
    console.log(JSON.stringify({ sha256: digest, ...summary }))
    if (summary.conflicts.length) process.exitCode = 1
  } finally { await db.$disconnect() }
}

if (import.meta.main) main().catch(error => {
  if (error instanceof z.ZodError) {
    const invalidFields = [...new Set(error.issues.map(issue => issue.path.join('.')))].slice(0, 20)
    console.error('Catalog snapshot validation failed at: ' + invalidFields.join(', '))
  } else {
    console.error('Catalog reconciliation stopped. Review the snapshot, media mappings and database connection.')
  }
  process.exitCode = 1
})
