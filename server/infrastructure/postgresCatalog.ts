import { categories, defaultCategoryImages } from '../../shared/catalog.js'
import { catalogSlug } from '../../shared/catalogSlug.js'
import type { Prisma, PrismaClient } from '../generated/prisma/client.js'

const presentation = new Map(categories.map(category => [catalogSlug(category.name), category]))
// Rule 6 of docs/category-management-spec.md: the admin picture, the built-in one, defaultCategoryImages, then the hero.
// Map lookups, so a slug like "constructor" never reads an Object member.
export const categoryImage = (slug: string, imageObjectKey?: string | null) =>
  imageObjectKey ?? presentation.get(slug)?.image ?? defaultCategoryImages.get(slug) ?? '/brand/indian-sweets-hero.webp'
const weight = new Map([[250, '250g'], [500, '500g'], [1000, '1kg']])
const include = {
  category: true,
  variants: { where: { active: true, weightGrams: { in: [250, 500, 1000] } }, orderBy: { weightGrams: 'asc' } },
  media: { orderBy: { sortOrder: 'asc' }, take: 1 },
} satisfies Prisma.ProductInclude
type Product = Prisma.ProductGetPayload<{ include: typeof include }>
const visible = {
  active: true,
  category: { active: true },
  AND: [250, 500, 1000].map(weightGrams => ({ variants: { some: { active: true, weightGrams } } })),
}

function asPublic(row: Product) {
  return {
    id: row.id, slug: row.slug, name: row.name, description: row.description,
    category: row.category.name, categorySlug: row.category.slug,
    image: row.media[0]?.objectKey ?? '/brand/indian-sweets-hero.webp',
    bestSeller: row.featured, inStock: row.inStock, videoUrl: row.featured ? row.videoObjectKey : null, currency: 'INR',
    stockLeftGrams: row.stockLeftGrams,
    variants: row.variants.map(item => ({ sku: item.sku, weight: weight.get(item.weightGrams), pricePaise: item.pricePaise,
      outOfStock: item.outOfStock })),
  }
}

export function postgresCatalog(prisma: PrismaClient) {
  return {
    categories: async () => (await prisma.category.findMany({ where: { active: true }, orderBy: { id: 'asc' } }))
      .map(({ name, slug, imageObjectKey }) => ({ name, slug, image: categoryImage(slug, imageObjectKey),
        route: presentation.get(slug)?.route ?? 'sweets/' + slug })),
    async page(query: string, category: string | undefined, cursor: number, limit: number) {
      if (cursor >= 2_147_483_647) return { data: [], nextCursor: null }
      const contains = query.replace(/[\\%_]/g, character => '\\' + character)
      const match = { contains, mode: 'insensitive' as const }
      const rows = await prisma.product.findMany({
        where: {
          ...visible, id: { gt: cursor },
          category: { active: true, ...(category ? { slug: category } : {}) },
          ...(query ? { OR: [{ name: match }, { description: match }, { category: { name: match } }] } : {}),
        },
        include, orderBy: { id: 'asc' }, take: limit + 1,
      })
      return { data: rows.slice(0, limit).map(asPublic), nextCursor: rows.length > limit ? String(rows[limit - 1].id) : null }
    },
    async product(slug: string) {
      const row = await prisma.product.findFirst({ where: { ...visible, slug }, include })
      return row ? asPublic(row) : undefined
    },
  }
}
