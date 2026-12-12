import { useEffect, useRef } from 'react'
import { Field } from '../components/Field'
import { formatPrice } from '../data/storefront'

// R17 (docs/coupon-codes-spec.md): the shopper types a code; the server checks it when the order is reserved and says the discount.

export const CODE_PROBLEM = 'Enter 3 to 20 letters or numbers, with no spaces.'
/** A code as the server stores it (capitals), or null when it isn't 3 to 20 letters or digits. */
export const couponCode = (text: string) => /^[A-Z0-9]{3,20}$/.test(text.trim().toUpperCase()) ? text.trim().toUpperCase() : null

export type OrderCoupon = { code: string; percentOff: number } | null | undefined
/** The server's refusals that belong to the coupon box: a code that doesn't work, or too many tries. */
export const COUPON_REFUSALS = ['COUPON_INVALID', 'COUPON_TRIES']

/** Why a typed code can't be sent, or '' (an empty box is fine: the code is optional). */
export const couponProblem = (text: string) => !text.trim() || couponCode(text) ? '' : CODE_PROBLEM

export function CouponBox({ value, change, error, locked }: { value: string; change: (value: string) => void; error: string; locked: boolean }) {
  const alert = useRef<HTMLParagraphElement>(null)
  // A refusal takes focus, so it is read (the R15-1 pattern).
  useEffect(() => { if (error) alert.current?.focus() }, [error])
  return <div className="cc-stack">
    <Field label="Coupon code (optional)" hint="Coupon checked when you continue.">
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
