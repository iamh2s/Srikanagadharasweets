import { catalogSlug } from '../../shared/catalogSlug'
import { cloudinaryMedia } from '../../shared/cloudinaryMedia'
import { categories as bundledCategories } from '../../shared/catalog'
import seasonalFruitsImage from '../assets/seasonal-fruits.webp'
import type { Product, Weight } from '../pages/ModulePages'
import { weightGrams } from './stockLeft'

const catalogChangeKey = 'kanagadhara.catalog.changed'
export type CatalogCategory = { name: string; slug: string; route: string; image: string }
// Category pictures bundled with the storefront instead of stored on Cloudinary.
const bundledImages = new Map([['/brand/seasonal-fruits.webp', seasonalFruitsImage]])
// The picture the shop shows for a category's image key.
export const categoryImage = (image: string) => bundledImages.get(image) ?? cloudinaryMedia(image)
export const defaultCatalogCategories = bundledCategories.map(item => ({ ...item, slug: catalogSlug(item.name) }))

export function categoryShopPath(item: CatalogCategory) {
  return item.route === 'gift-boxes' ? 'gift-boxes' : 'sweets/' + item.slug
}

export async function fetchCatalogCategories(signal: AbortSignal, cache?: RequestCache): Promise<CatalogCategory[]> {
  const response = await fetch('/api/v1/categories', { signal, ...(cache && { cache }), headers: { Accept: 'application/json' } })
  if (!response.ok) throw new Error('Categories unavailable.')
  const { data } = await response.json()
  if (!Array.isArray(data)) throw new Error('Invalid catalog categories.')
  return data.map(item => {
    if (typeof item?.name !== 'string' || typeof item.image !== 'string' ||
        typeof item.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.slug)) throw new Error('Invalid catalog category.')
    return { name: item.name, slug: item.slug, image: categoryImage(item.image),
      route: item.route === 'gift-boxes' ? 'gift-boxes' : 'sweets/' + item.slug }
  })
}

// Loads the storefront data now, and again on a catalog change, on focus, coming back to the tab and every 30 s while
// visible. A browser fires focus just after the page loads, so on focus, visibility or the timer a running load is left
// to finish, and a load finished within 10 s is enough. stop() aborts a running load.
export function watchStorefront(load: (signal: AbortSignal, cache?: RequestCache) => Promise<unknown>) {
  let running: AbortController | undefined
  let loadedAt = -Infinity
  const start = (cache?: RequestCache) => {
    const pending = new AbortController()
    running = pending
    load(pending.signal, cache).then(() => { loadedAt = Date.now() }, () => {}).finally(() => { if (running === pending) running = undefined })
  }
  const refreshIfStale = () => { if (!running && Date.now() - loadedAt >= 10_000) start() }
  // An admin change (this tab or another): a running load may carry the old data, so it is dropped, and the new load
  // reads past the browser cache and stores the fresh copy for the next page load.
  const changed = () => { running?.abort(); start('reload') }
  start()
  const onStorage = (event: StorageEvent) => { if (event.key === catalogChangeKey) changed() }
  const whenVisible = () => { if (document.visibilityState === 'visible') refreshIfStale() }
  window.addEventListener('focus', refreshIfStale)
  window.addEventListener('storage', onStorage)
  window.addEventListener(catalogChangeKey, changed)
  document.addEventListener('visibilitychange', whenVisible)
  const timer = window.setInterval(whenVisible, 30_000)
  return () => {
    running?.abort()
    running = undefined
    window.clearInterval(timer)
    window.removeEventListener('focus', refreshIfStale)
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(catalogChangeKey, changed)
    document.removeEventListener('visibilitychange', whenVisible)
  }
}
const weights: Weight[] = ['250g', '500g', '1kg']
type ApiProduct = Omit<Product, 'prices' | 'soldOut'> & { variants: { id?: number; weight: Weight; pricePaise: number; outOfStock?: boolean }[] }

/** A weight can't be bought when the shop ticked it out, the product is marked out, or the pack is bigger than the stock left. */
export const isSoldOut = (product: Pick<Product, 'inStock' | 'soldOut' | 'stockLeftGrams'>, weight: Weight) =>
  product.inStock === false || Boolean(product.soldOut?.includes(weight))
  || (typeof product.stockLeftGrams === 'number' && weightGrams[weight] > product.stockLeftGrams)

/** "Sold out" for a pack bigger than what is left; "Out of stock" when the sweet or that weight is out. */
export const soldOutLabel = (product: Pick<Product, 'inStock' | 'soldOut' | 'stockLeftGrams'>, weight: Weight) =>
  product.inStock === false || product.soldOut?.includes(weight) || product.stockLeftGrams === 0 ? 'Out of stock' : 'Sold out'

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
  const soldOut = variants.filter(variant => variant.outOfStock).map(variant => variant.weight)
  return {
    ...product, image: cloudinaryMedia(product.image) === product.image ? image : cloudinaryMedia(product.image), prices,
    ...(soldOut.length && { soldOut }),
  }
}

export async function fetchCatalog(signal: AbortSignal, path = '/api/v1/products', archived = false, publicCache?: RequestCache): Promise<Product[]> {
  // The public list goes through the normal cache (or the one asked for): no-store sends Pragma: no-cache, which makes
  // the CDN wait for the API. Admin lists stay uncached.
  const cache = path === '/api/v1/products' ? publicCache : 'no-store'
  const items: Product[] = []
  const params = new URLSearchParams(path === '/api/v1/products' ? { limit: '50' } : archived ? { archived: '1' } : {})
  const cursors = new Set<string>()
  while (true) {
    const response = await fetch(`${path}?${params}`, {
      signal, ...(cache && { cache }), headers: { Accept: 'application/json' },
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
