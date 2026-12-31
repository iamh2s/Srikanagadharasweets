import { Link } from 'react-router-dom'
import { storeEmail, storePhone, storePhoneHref } from '../data/storeContact'
import type { CartLine } from '../components/ShoppingOverlays'

// R19 (docs/offer-checkout-spec.md §10): an offer box is ordered as OFFER-<id>; the browser sends only that and a quantity,
// and the server prices it. A cart line with a negative product id is an offer (offerCartProduct).
export const isOfferLine = (line: Pick<CartLine, 'product'>) => line.product.id < 0
export const hasOffer = (cart: Pick<CartLine, 'product'>[]) => cart.some(isOfferLine)
export const isOfferSku = (sku: string) => sku.startsWith('OFFER-')
export const orderSku = (product: { id: number }, weight: string) => product.id < 0 ? 'OFFER-' + -product.id : `KS-${product.id}-${weight}`

/** The most boxes of one offer in an order; the server refuses more (spec §1, open question 2). */
export const OFFER_MAX = 10
export const offerQuantityProblem = (cart: Pick<CartLine, 'product' | 'quantity'>[]) => {
  const over = cart.find(line => isOfferLine(line) && line.quantity > OFFER_MAX)
  return over ? `You can order up to ${OFFER_MAX} of ${over.product.name} at a time. Lower the quantity in your bag.` : ''
}

export const COUPON_OFFER_NOTE = 'Coupons don\'t apply to offer boxes.'
export const CHOICE_LINE = 'Call us or send us an email with your choice of sweets.'

/** The offer box is made after the shopper says which sweets they want. */
export const ChoiceLine = () => <p>{CHOICE_LINE} <a className="cc-link cc-tap" href={storePhoneHref}>{storePhone}</a> <a className="cc-link cc-tap" href={'mailto:' + storeEmail}>{storeEmail}</a></p>

export const OFFER_UNAVAILABLE = 'OFFER_UNAVAILABLE'

/** 409 OFFER_UNAVAILABLE: the server's words, and the way to take the box out of the bag. */
export const OfferUnavailable = ({ message }: { message: string }) => <>{message} <Link className="cc-link cc-tap" to="/cart">Go to your bag to remove it</Link></>
