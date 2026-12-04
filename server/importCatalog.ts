import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { PrismaPg } from '@prisma/adapter-pg'
import { z } from 'zod'
import { PrismaClient } from './generated/prisma/client.js'
import { categories } from '../shared/catalog.js'
import { catalogSlug } from '../shared/catalogSlug.js'

const validSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const row = z.object({
  id: z.number().int().positive().max(2_147_483_646),
  slug: z.string().max(120).regex(validSlug),
  name: z.string().min(1).max(120), category: z.string().min(1).max(120),
  description: z.string().min(1), image: z.string().min(1), prices: z.string(),
  archived: z.union([z.literal(0), z.literal(1)]),
  best_seller: z.union([z.literal(0), z.literal(1)]),
})
const money = z.number().int().positive().max(2_147_483_647)
const priceFields = z.strictObject({ '250g': money, '500g': money, '1kg': money })
const variants = [['250g', 250], ['500g', 500], ['1kg', 1000]] as const

function httpsMedia(input: string) {
  try {
    const url = new URL(input)
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && input.length <= 512
  } catch { return false }
}

export function readImport(source: string, media = new Map<string, string>()) {
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    const rows = db.prepare('SELECT id, slug, name, category, description, image, prices, archived, best_seller FROM catalog_products ORDER BY id').all()
    return rows.map(raw => {
      const product = row.parse(raw)
      const prices = priceFields.parse(JSON.parse(product.prices))
      const mapped = media.get(product.image)
      const image = mapped && httpsMedia(mapped) ? mapped
        : httpsMedia(product.image) || /^\/products\/[\w-]+\.(?:webp|png|jpe?g)$/i.test(product.image) ? product.image : null
      const categorySlug = catalogSlug(product.category)
      if (!categorySlug || categorySlug.length > 120) throw new Error('Invalid source category slug.')
      return { id: product.id, slug: product.slug, name: product.name, category: product.category, categorySlug,
        description: product.description, active: !product.archived, featured: Boolean(product.best_seller), image,
        variants: variants.map(([weight, weightGrams]) => ({ sku: `KS-${product.id}-${weight}`, weightGrams, pricePaise: prices[weight], active: !product.archived })),
      }
    })
  } finally { db.close() }
}

async function importRows(prisma: PrismaClient, rows: ReturnType<typeof readImport>) {
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE "Category", "Product", "ProductVariant", "ProductMedia" IN SHARE ROW EXCLUSIVE MODE`
    const names = new Map(categories.map(category => [catalogSlug(category.name), category.name]))
    for (const row of rows) {
      if (names.has(row.categorySlug) && names.get(row.categorySlug) !== row.category) throw new Error('Conflicting category names.')
      names.set(row.categorySlug, row.category)
    }
    const categoriesBySlug = new Map<string, number>()
    for (const [slug, name] of names) {
      const category = await tx.category.upsert({ where: { slug }, create: { slug, name }, update: {} })
      if (category.name !== name || !category.active) throw new Error('Destination category differs from the source.')
      categoriesBySlug.set(slug, category.id)
    }
    for (const product of rows) {
      const data = {
        id: product.id, slug: product.slug, name: product.name, description: product.description,
        categoryId: categoriesBySlug.get(product.categorySlug)!, active: product.active, featured: product.featured,
      }
      const existing = await tx.product.findUnique({
        where: { id: product.id }, include: { variants: { orderBy: { weightGrams: 'asc' } }, media: { orderBy: { sortOrder: 'asc' } } },
      })
      if (existing) {
        if (Object.entries(data).some(([key, value]) => existing[key as keyof typeof existing] !== value) ||
            existing.variants.length !== product.variants.length || existing.variants.some((variant, i) =>
              Object.entries(product.variants[i]).some(([key, value]) => variant[key as keyof typeof variant] !== value)) ||
            existing.media.length !== 1 || existing.media[0].sortOrder !== 0 || existing.media[0].objectKey !== product.image) {
          throw new Error('Destination product differs from the source. No rows were changed.')
        }
      } else {
        await tx.product.create({ data: { ...data, variants: { create: product.variants },
          media: { create: { sortOrder: 0, objectKey: product.image! } },
        } })
      }
    }
    await tx.$executeRaw`DO $sequence$
      DECLARE next_id bigint;
      BEGIN
        SELECT GREATEST(COALESCE(MAX("id")::bigint + 1, 1),
          (SELECT last_value + CASE WHEN is_called THEN 1 ELSE 0 END FROM "Product_id_seq"))
        INTO next_id FROM "Product";
        EXECUTE format('ALTER SEQUENCE "Product_id_seq" RESTART WITH %s', next_id);
      END $sequence$`
  }, { timeout: 30_000 })
}

async function main() {
  const { values } = parseArgs({ options: { source: { type: 'string' }, 'media-map': { type: 'string' }, apply: { type: 'boolean' } } })
  if (!values.source) throw new Error('Pass --source with the path to a SQLite copy.')
  const mappings = values['media-map'] ? z.record(z.string(), z.string()).parse(JSON.parse(readFileSync(values['media-map'], 'utf8'))) : {}
  const rows = readImport(values.source, new Map(Object.entries(mappings)))
  const unresolvedMedia = rows.filter(product => !product.image).length
  console.log(JSON.stringify({ mode: values.apply ? 'apply' : 'dry-run', products: rows.length,
    archived: rows.filter(product => !product.active).length, variants: rows.length * variants.length, unresolvedMedia }))
  if (!values.apply) return
  if (!rows.length || unresolvedMedia) throw new Error('Apply requires source products and a public HTTPS mapping for each unresolved photo.')
  const connectionString = process.env.DATABASE_URL ?? ''
  const destination = new URL(connectionString)
  if (process.env.NODE_ENV === 'production' || !['postgresql:', 'postgres:'].includes(destination.protocol) ||
      destination.hostname !== '127.0.0.1' || destination.pathname !== '/sks_foundation' ||
      destination.port !== '55433' || destination.search || destination.hash) {
    throw new Error('Apply is restricted to the disposable loopback foundation database.')
  }
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString, connectionTimeoutMillis: 2000 }) })
  try {
    await importRows(prisma, rows)
    console.log('Catalog import verified and committed.')
  } finally { await prisma.$disconnect() }
}

void main().catch(() => {
  console.error('Catalog import stopped. Verify the source schema, media mappings and disposable destination. No partial catalog rows were committed.')
  process.exitCode = 1
})
