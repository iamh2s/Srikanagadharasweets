import { giftProgress, type GiftStep } from '../../shared/codeGift'
import { formatPrice } from './storefront'

// A code a person shares (?code=RAVI5). Kept in this browser for 30 days, so the bag and the checkout can use it later.
// The server decides what it is worth: this only remembers the text.

const KEY = 'sks-gift-code'
const KEEP_MS = 30 * 24 * 60 * 60 * 1000
const CODE = /^[A-Za-z0-9]{3,20}$/

export function keptCode(now = Date.now()) {
  try {
    const stored = localStorage.getItem(KEY)
    if (!stored) return ''
    const { code, at } = JSON.parse(stored)
    if (typeof code === 'string' && CODE.test(code) && now - at < KEEP_MS) return code.toUpperCase()
    localStorage.removeItem(KEY) // Too old or unreadable: the cookie page says it is removed.
    return ''
  } catch { return '' }
}

export function forgetCode() {
  try { localStorage.removeItem(KEY) } catch { /* Storage is optional. */ }
}

/** The code in an address's query and the query without it, or null when there is no code we would send. */
export function codeInAddress(search: string) {
  const query = new URLSearchParams(search)
  const code = query.get('code')
  if (!code || !CODE.test(code)) return null
  query.delete('code')
  const rest = query.toString()
  return { code: code.toUpperCase(), search: rest ? '?' + rest : '' }
}

/** Run once before the router starts: keeps the code of a shared link and takes it out of the address bar. */
export function takeCodeFromAddress() {
  const found = codeInAddress(location.search)
  if (!found) return
  try { localStorage.setItem(KEY, JSON.stringify({ code: found.code, at: Date.now() })) } catch { return }
  history.replaceState(history.state, '', location.pathname + found.search + location.hash)
}

const answers = new Map<string, GiftStep[] | null>()

/** The gift steps of a person's code, or null: a normal coupon, a wrong or stopped code, or no answer just now. */
export async function giftSteps(code: string): Promise<GiftStep[] | null> {
  const known = answers.get(code)
  if (known !== undefined) return known
  const response = await fetch('/api/v1/gift/' + encodeURIComponent(code), { cache: 'no-store' }).catch(() => null)
  if (response?.status === 404) {
    answers.set(code, null)
    if (keptCode() === code) forgetCode()
    return null
  }
  // Too many questions or no network: keep the code and ask again later.
  const steps = response?.ok ? (await response.json().catch(() => null))?.data?.steps : null
  if (!Array.isArray(steps) || !steps.length) return null
  answers.set(code, steps)
  return steps
}

const rupees = (paise: number) => formatPrice(Math.ceil(paise / 100))

/** What the bag says about the gift. The order's own discount is the real one. */
export function giftLine(steps: GiftStep[], sweetsPaise: number) {
  const { percent, next } = giftProgress(steps, sweetsPaise)
  if (percent === null) return next ? `Add ${rupees(next.missingPaise)} more for ${next.percent}% off your first order.` : ''
  return `Your gift: ${percent}% off your first order.` + (next ? ` Add ${rupees(next.missingPaise)} more for ${next.percent}%.` : '')
}

/** "5% off from ₹500, 10% off from ₹1,000" for the welcome box. */
export const giftSummary = (steps: GiftStep[]) => steps.map(step => `${step.percent}% off from ${rupees(step.fromPaise)}`).join(', ')

/** Codes exist only with the real checkout. */
export const giftsOn = import.meta.env?.VITE_POSTGRES_CHECKOUT === '1'

type Line = { product: { id: number; prices: Record<string, number> }; weight: string; quantity: number }
/** The sweets of a bag before any discount, in paise. Offer boxes (negative ids) don't count. */
export const sweetsPaise = (cart: Line[]) =>
  Math.round(cart.reduce((sum, { product, weight, quantity }) => sum + (product.id < 0 ? 0 : product.prices[weight] * quantity), 0) * 100)
