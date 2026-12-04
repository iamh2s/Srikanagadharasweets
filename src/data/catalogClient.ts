import { catalogSlug } from '../../shared/catalogSlug'
import { cloudinaryMedia } from '../../shared/cloudinaryMedia'
import type { Product, Weight } from '../pages/ModulePages'

export const catalogChangeKey = 'kanagadhara.catalog.changed'
const weights: Weight[] = ['250g', '500g', '1kg']
type ApiProduct = Omit<Product, 'prices'> & { variants: { weight: Weight; pricePaise: number }[] }

export function productSlug(product: Product) {
  return product.slug ?? catalogSlug(product.name)
}

export function catalogProduct({ variants, ...product }: ApiProduct, acceptIncomplete = false): Product {
  if (!Number.isSafeInteger(product.id) || typeof product.slug !== 'string' || !product.slug ||
      ![product.name, product.category, product.image, product.description].every(field => typeof field === 'string')) {
    throw new Error('The catalog response is invalid.')
  }
  if (product.videoUrl != null &&
      (typeof product.videoUrl !== 'string' ||
        !/^(?:\/api\/v1\/catalog-videos\/[a-f0-9]{64}|https:\/\/res\.cloudinary\.com\/[a-z0-9_-]+\/video\/upload\/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+)$/i.test(product.videoUrl))) {
    throw new Error('The catalog video URL is invalid.')
  }
  const prices = Object.fromEntries(variants.map(({ weight, pricePaise }) => [weight, pricePaise / 100])) as Product['prices']
  if (!acceptIncomplete && (variants.length !== weights.length || !weights.every(weight => Number.isFinite(prices[weight]) && prices[weight] > 0))) {
    throw new Error('The catalog prices are invalid.')
  }
  const origin = import.meta.env.VITE_MEDIA_ORIGIN
  const image = origin && /^\/products\/[-\w]+\.(?:webp|png|jpe?g)$/i.test(product.image)
    ? origin.replace(/\/+$/, '') + product.image
    : product.image
  return { ...product, image: cloudinaryMedia(product.image) === product.image ? image : cloudinaryMedia(product.image), prices }
}

export async function fetchCatalog(signal: AbortSignal, path = '/api/v1/products', archived = false): Promise<Product[]> {
  const items: Product[] = []
  const params = new URLSearchParams(path === '/api/v1/products' ? { limit: '50' } : archived ? { archived: '1' } : {})
  const cursors = new Set<string>()
  while (true) {
    const response = await fetch(`${path}?${params}`, {
      signal, cache: 'no-store', headers: { Accept: 'application/json' },
    })
    if (!response.ok) throw new Error('Catalog unavailable.')
    const page: { data: ApiProduct[]; nextCursor: string | null } = await response.json()
    items.push(...page.data.map(row => catalogProduct(row, path === '/api/v1/admin/products')))
    if (page.nextCursor === null) return items
    if (typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor)) throw new Error('Invalid catalog cursor.')
    cursors.add(page.nextCursor)
    params.set('cursor', page.nextCursor)
  }
}

export function notifyCatalogChanged() {
  window.dispatchEvent(new Event(catalogChangeKey))
  try { localStorage.setItem(catalogChangeKey, String(Date.now())) } catch { /* Same-tab refresh is still available. */ }
}
