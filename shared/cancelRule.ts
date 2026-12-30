// The owner's cancel rule (29 Dec 2026, docs/cancel-and-code-owners-spec.md). The admin panel and the policy pages both read it.
export const CANCEL_FEE_PERCENT = 20
export const REFUND_BUSINESS_DAYS = 10
// The one case without the fee (owner, 30 Dec 2026): the charge is told only after the order, so whoever says no to it gets everything
// back. In the admin panel that is "Our shop cancels".
export const DELIVERY_REFUSED = 'If you do not want to pay the delivery charge, tell us before you pay it. We cancel the order and give all your money back.'

export type CancelledBy = 'customer' | 'shop'

// What the admin panel fills in; the admin may change it. The fee is taken from the sweets only, so a delivery charge in the
// same payment goes back in full; it is in whole rupees, rounded down for the customer.
export function suggestedRefund({ paidPaise, deliveryPaise, refundedPaise, by }: {
  paidPaise: number; deliveryPaise: number; refundedPaise: number; by: CancelledBy
}) {
  const feePaise = by === 'shop' ? 0 : Math.floor((paidPaise - deliveryPaise) * CANCEL_FEE_PERCENT / 10_000) * 100
  return { feePaise, refundPaise: Math.max(0, paidPaise - feePaise - refundedPaise) }
}
