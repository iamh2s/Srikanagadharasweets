import type { CartLine } from '../components/ShoppingOverlays'
import { products } from './storefront'

const cartKey = 'kanagadhara.cart.v2'
const wishlistKey = 'kanagadhara.wishlist.v2'
const legacyCartKey = 'kanagadhara.cart.v1'
const legacyWishlistKey = 'kanagadhara.wishlist.v1'
const reviewKey = 'kanagadhara.catalog-review.v2'
const reusedIds = new Set([5, 6, 7, 8])

function isReused(id: unknown): boolean {
  return typeof id === 'number' && reusedIds.has(id)
}

function hasStorage(key: string): boolean {
  try {
    return window.localStorage.getItem(key) !== null
  } catch {
    return false
  }
}

function readList(key: string): unknown[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]')
    return Array.isArray(stored) ? stored : []
  } catch {
    return []
  }
}

function writeList(key: string, values: unknown[]) {
  try {
    window.localStorage.setItem(key, JSON.stringify(values))
  } catch {
    // Shopping still works for the current visit when storage is unavailable.
  }
}

export function loadCart(catalog = products): CartLine[] {
  const lines = new Map<string, CartLine>()
  const current = hasStorage(cartKey)
  for (const saved of readList(current ? cartKey : legacyCartKey)) {
    if (typeof saved !== 'object' || saved === null) continue
    const { productId, weight, quantity } = saved as Record<string, unknown>
    if (!current && isReused(productId)) continue
    const product = catalog.find((item) => item.id === productId)
    if (!product || (weight !== '250g' && weight !== '500g' && weight !== '1kg')) continue
    if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity <= 0) continue

    lines.set(`${product.id}-${weight}`, { product, weight, quantity })
  }
  return [...lines.values()]
}

export function saveCart(cart: CartLine[], preserveUnknown = false, preserveOffers = false) {
  const visible = cart.map(({ product, weight, quantity }) => ({
    productId: product.id,
    weight,
    quantity,
  }))
  const unresolved = (preserveUnknown || preserveOffers) ? readList(cartKey).filter(saved => {
    if (typeof saved !== 'object' || saved === null) return false
    const { productId } = saved as { productId?: number }
    if (typeof productId !== 'number' || !Number.isSafeInteger(productId) || visible.some(line => line.productId === productId && line.weight === (saved as { weight?: unknown }).weight)) return false
    return productId < 0 ? preserveOffers : preserveUnknown && !products.some(product => product.id === productId)
  }) : []
  writeList(cartKey, [...visible, ...unresolved])
}

export function loadWishlist(): number[] {
  const current = hasStorage(wishlistKey)
  const saved = readList(current ? wishlistKey : legacyWishlistKey).filter(id => current || !isReused(id))
  return current ? [...new Set(saved.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0))]
    : products.filter(({ id }) => saved.includes(id)).map(({ id }) => id)
}

export function saveWishlist(wishlist: number[]) {
  writeList(wishlistKey, wishlist)
}

export function needsSavedItemsReview(): boolean {
  return !hasStorage(reviewKey) && (
    readList(legacyCartKey).some(line => line !== null && typeof line === 'object' && isReused((line as { productId?: unknown }).productId)) ||
    readList(legacyWishlistKey).some(isReused)
  )
}

export function acknowledgeSavedItemsReview() {
  writeList(reviewKey, [])
}
