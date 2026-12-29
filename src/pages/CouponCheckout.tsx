import { useEffect, useRef } from 'react'
import { Field } from '../components/Field'
import { forgetCode, keptCode } from '../data/giftCode'
import { formatPrice } from '../data/storefront'
import { COUPON_OFFER_NOTE } from './OfferCheckout'

// R17 (docs/coupon-codes-spec.md): the shopper types a code; the server checks it when the order is reserved and says the discount.

export const CODE_PROBLEM = 'Enter 3 to 20 letters or numbers, with no spaces.'
/** A code as the server stores it (capitals), or null when it isn't 3 to 20 letters or digits. */
export const couponCode = (text: string) => /^[A-Z0-9]{3,20}$/.test(text.trim().toUpperCase()) ? text.trim().toUpperCase() : null

export type OrderCoupon = { code: string; percentOff: number } | null | undefined

/**
 * One Idempotency-Key for one request: the same body keeps it (a lost answer retries safely) and any change gets a new one,
 * because the server answers the same key with another body, such as another coupon code, with 409 ORDER_CHANGED.
 */
export function intentKey(slot: { current: { text: string; key: string } | null }, request: unknown) {
  const text = JSON.stringify(request)
  if (slot.current?.text !== text) slot.current = { text, key: crypto.randomUUID() }
  return slot.current.key
}

/** The coupon of an admin order, at the top level of the order (contract c7c5512 and later); an older answer shows none. */
export function orderCoupon(order: { coupon?: OrderCoupon; discountPaise?: number }) {
  return { coupon: order.coupon ?? null, discountPaise: order.discountPaise ?? 0 }
}
/** The server's refusals that belong to the coupon box. */
export const COUPON_REFUSALS = ['COUPON_INVALID', 'COUPON_TRIES', 'COUPON_MINIMUM', 'COUPON_FIRST_ORDER']

/** What the coupon box says for a refusal, and whether to empty it. A code that can't work again is forgotten. */
export function couponRefusal(err: unknown, typed: string) {
  const { code, fromPaise, sweetsPaise } = err as { code?: string; fromPaise?: number; sweetsPaise?: number }
  const own = keptCode() === couponCode(typed)
  if (own && (code === 'COUPON_INVALID' || code === 'COUPON_FIRST_ORDER')) forgetCode()
  const missing = code === 'COUPON_MINIMUM' && fromPaise! > sweetsPaise! ? Math.ceil((fromPaise! - sweetsPaise!) / 100) : 0
  return {
    message: missing ? `Add ${formatPrice(missing)} more to use this code.`
      : err instanceof Error ? err.message : 'This coupon code doesn’t work for this order.',
    empty: code === 'COUPON_FIRST_ORDER',
  }
}

/** Why a typed code can't be sent, or '' (an empty box is fine: the code is optional). */
export const couponProblem = (text: string) => !text.trim() || couponCode(text) ? '' : CODE_PROBLEM

export function CouponBox({ value, change, error, locked, offerBox = false }: { value: string; change: (value: string) => void; error: string; locked: boolean; offerBox?: boolean }) {
  const alert = useRef<HTMLParagraphElement>(null)
  // A refusal takes focus, so it is read (the R15-1 pattern).
  useEffect(() => { if (error) alert.current?.focus() }, [error])
  return <div className="cc-stack">
    <Field label="Coupon code (optional)" hint={offerBox ? 'Coupon checked when you continue. ' + COUPON_OFFER_NOTE : 'Coupon checked when you continue.'}>
      <input name="coupon-code" maxLength={20} autoComplete="off" autoCapitalize="characters" spellCheck={false} value={value} disabled={locked}
        aria-invalid={error ? true : undefined} onChange={event => change(event.target.value.toUpperCase())} />
    </Field>
    {error && <p role="alert" ref={alert} tabIndex={-1}>{error}</p>}
  </div>
}

/** "Coupon TEST10 (10% off sweets) −₹31", from the order the server returned. */
export function CouponLine({ coupon, discountPaise }: { coupon: OrderCoupon; discountPaise?: number }) {
  if (!coupon) return null
  return <div className="cc-total"><span>Coupon {coupon.code} ({coupon.percentOff}% off sweets)</span><strong>−{formatPrice((discountPaise ?? 0) / 100)}</strong></div>
}
