// The owner's cancel rule (29 Dec 2026, docs/cancel-and-code-owners-spec.md). The admin panel and the policy pages both read it.
export const CANCEL_FEE_PERCENT = 30
export const REFUND_BUSINESS_DAYS = 10
// A customer who asks sooner than this after ordering pays no fee; 0 turns it off.
export const FREE_CANCEL_MINUTES = 60

export type CancelledBy = 'customer' | 'shop'

// What the admin panel fills in; the admin may change it. The fee is in whole rupees, rounded down for the customer.
export function suggestedRefund({ paidPaise, refundedPaise, by, orderedAt, sent, now }: {
  paidPaise: number; refundedPaise: number; by: CancelledBy; orderedAt: string | Date; sent: boolean; now: number
}) {
  const free = by === 'shop' || (!sent && now - new Date(orderedAt).getTime() < FREE_CANCEL_MINUTES * 60_000)
  const feePaise = free ? 0 : Math.floor(paidPaise * CANCEL_FEE_PERCENT / 10_000) * 100
  return { feePaise, refundPaise: Math.max(0, paidPaise - feePaise - refundedPaise) }
}
