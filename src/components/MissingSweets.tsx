import { createContext, useContext, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import type { Product, Weight } from '../pages/ModulePages'
import type { CartLine } from './ShoppingOverlays'
import { orderSku } from '../pages/OfferCheckout'
import { bagGrams } from '../data/bagStock'
import { isSoldOut, productSlug, soldOutLabel } from '../data/catalogClient'
import { gramsText, weightGrams } from '../data/stockLeft'
import { formatPrice } from '../data/storefront'
import './MissingSweets.css'

// The checkout's "which sweet is missing" block. The same one serves the gate, the reserve error and the "Shop confirms" order.

export type Missing = { sku: string; leftGrams: number }
export type StockProblem = { items: Missing[]; heldByOrder?: string }
type ShopValue = {
  cart: CartLine[]; products: Product[]
  addToCart: (product: Product, weight: Weight) => unknown
  updateQuantity: (productId: number, weight: Weight, change: number) => void
}
export const Shop = createContext<ShopValue | null>(null)

// Sweets reported missing since the page opened. The list's stock can lag behind that answer (other orders hold grams), so
// they are never suggested back, not even by the empty bag that follows removing the last one.
const reported = new Set<number>()

/** The sweets named by a 409 STOCK_UNAVAILABLE; null for any other error, or a server that doesn't name them. */
export function stockProblem(error: unknown): StockProblem | null {
  const { code, items, heldByOrder } = (error ?? {}) as { code?: unknown; items?: unknown; heldByOrder?: unknown }
  if (code !== 'STOCK_UNAVAILABLE' || !Array.isArray(items)) return null
  const named = items.filter((item): item is Missing => typeof item?.sku === 'string' && Number.isFinite(item.leftGrams) && item.leftGrams >= 0)
  return named.length ? { items: named, heldByOrder: typeof heldByOrder === 'string' ? heldByOrder : undefined } : null
}

/** The bag lines the browser already knows the shop can't give. */
export const unavailableLines = (cart: CartLine[]): Missing[] => cart.flatMap(({ product, weight }) => {
  const left = product.stockLeftGrams
  const over = typeof left === 'number' && bagGrams(cart, product.id) > left
  if (!over && !isSoldOut(product, weight)) return []
  const gone = typeof left !== 'number' || soldOutLabel(product, weight) === 'Out of stock'
  return [{ sku: orderSku(product, weight), leftGrams: gone ? 0 : left }]
})

/** One row per missing sweet that is still in the bag. */
function missingRows(items: Missing[], cart: CartLine[]) {
  const rows = new Map<number, { lines: CartLine[]; leftGrams: number }>()
  for (const line of cart) {
    const item = items.find(({ sku }) => sku === orderSku(line.product, line.weight))
    if (!item) continue
    const row = rows.get(line.product.id) ?? { lines: [], leftGrams: item.leftGrams }
    row.lines.push(line)
    rows.set(line.product.id, row)
  }
  return [...rows].map(([id, { lines, leftGrams }]) => {
    const { name } = lines[0].product
    const weights = id < 0 ? '' : ` (${lines.map(line => gramsText(weightGrams[line.weight])).join(', ')})`
    const text = id < 0 || leftGrams === 0 ? `${name}${weights} is sold out right now.`
      : `Only ${gramsText(leftGrams)} of ${name} is left. You have ${gramsText(bagGrams(cart, id))} in your bag.`
    return { id, name, lines, text }
  })
}

// Up to four sweets that can be bought now: the missing sweets' categories first, then best sellers.
function moreLikeThese(products: Product[], missing: number[], exclude: Set<number>) {
  const categories = new Set(products.filter(product => missing.includes(product.id)).map(product => product.category))
  const buyable = products.flatMap(product => {
    const weight = (['250g', '500g', '1kg'] as const).find(option => !isSoldOut(product, option))
    return weight && !exclude.has(product.id) ? [{ product, weight }] : []
  })
  const alike = buyable.filter(({ product }) => categories.has(product.category))
  return [...alike, ...buyable.filter(pick => pick.product.bestSeller && !alike.includes(pick))].slice(0, 4)
}

function MoreSweets({ shop, missing }: { shop: ShopValue; missing: number[] }) {
  // What was in the bag when the cards appeared stays out; a card the visitor then adds stays on screen and says so.
  const [atStart] = useState(() => shop.cart.map(line => line.product.id))
  const picks = moreLikeThese(shop.products, missing, new Set([...atStart, ...reported]))
  if (!picks.length) return null
  return <>
    <h3>{missing.length ? 'Explore more sweets like this' : 'Explore more sweets'}</h3>
    <ul className="ks-more">{picks.map(({ product, weight }) => {
      const added = shop.cart.some(line => line.product.id === product.id)
      const pack = gramsText(weightGrams[weight])
      return <li key={product.id}>
        <img src={product.image} alt="" loading="lazy" />
        <Link to={`/products/${productSlug(product)}`}>{product.name}</Link>
        <span>{pack} · {formatPrice(product.prices[weight])}</span>
        {/* aria-disabled, not disabled: the pressed button keeps focus. */}
        <button type="button" className="button button-outline" aria-disabled={added || undefined}
          aria-label={added ? `Added to bag: ${product.name}` : `Add to bag: ${product.name}, ${pack}`}
          onClick={() => { if (!added) shop.addToCart(product, weight) }}>{added ? 'Added to bag' : 'Add to bag'}</button>
      </li>
    })}</ul>
  </>
}

/** `problem` names the missing sweets; without one (the empty bag) only the other sweets show. */
export function MissingSweets({ problem }: { problem: StockProblem | null }) {
  const shop = useContext(Shop)
  const [removed, setRemoved] = useState('')
  const done = useRef<HTMLParagraphElement>(null)
  // The suggestions follow the sweets first reported missing, so removing one from the bag doesn't change the cards.
  const [missing] = useState(() => {
    const ids = (problem?.items ?? []).flatMap(({ sku }) => {
      const found = sku.match(/^KS-(\d+)-/)
      return found ? [Number(found[1])] : []
    })
    for (const id of ids) reported.add(id)
    // Without a problem (the emptied bag) the sweets reported earlier still say what is alike.
    return problem ? ids : [...reported]
  })
  if (!shop) return null
  const rows = problem ? missingRows(problem.items, shop.cart) : []
  function remove(row: (typeof rows)[number]) {
    for (const line of row.lines) shop!.updateQuantity(line.product.id, line.weight, -line.quantity)
    setRemoved(`${row.name} removed from your bag.`)
    // The button leaves with its row; focus moves to the line that says so.
    requestAnimationFrame(() => done.current?.focus())
  }
  return <div className="ks-missing">
    {problem?.heldByOrder && <p>Your earlier order is not paid yet and still holds this sweet.{' '}
      <Link className="cc-link" to={'/payment/status?order=' + encodeURIComponent(problem.heldByOrder)}>Open that order</Link></p>}
    {rows.length > 0 && <>
      <ul className="ks-missing-lines">{rows.map(row => <li key={row.id}>
        <span>{row.text}</span>
        <button type="button" className="button button-outline" aria-label={`Remove from bag: ${row.name}`} onClick={() => remove(row)}>Remove from bag</button>
      </li>)}</ul>
      <Link className="cc-link" to="/cart">Change your bag</Link>
    </>}
    {removed && <p ref={done} tabIndex={-1}>{removed}</p>}
    <MoreSweets shop={shop} missing={missing} />
  </div>
}
