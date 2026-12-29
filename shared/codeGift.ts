// Codes for people (docs/cancel-and-code-owners-spec.md, part 2): the gift grows with the sweets in the bag. The server
// prices an order with this, and the bag shows "Add ₹200 more for 10%" with it.
export type GiftStep = { fromPaise: number, percent: number }
export const GIFT_STEPS: GiftStep[] = [{ fromPaise: 50_000, percent: 5 }, { fromPaise: 100_000, percent: 10 }, { fromPaise: 200_000, percent: 15 }]

// sweetsPaise is the sweets before any discount, never offer boxes. percent is null below the first step.
export function giftProgress(steps: GiftStep[], sweetsPaise: number) {
  const next = steps.find(step => step.fromPaise > sweetsPaise)
  return {
    percent: steps.filter(step => step.fromPaise <= sweetsPaise).at(-1)?.percent ?? null,
    next: next ? { percent: next.percent, missingPaise: next.fromPaise - sweetsPaise } : null,
  }
}

// The admin's view of a code for a person: GET /api/v1/admin/coupons, the field `owner` (null on a normal coupon).
// toPayPaise is below zero when an order was cancelled or refunded after its share was paid.
export type CodeOwner = {
  name: string, phone: string, percent: number, steps: GiftStep[]
  orders: number, sweetsPaise: number, earnedPaise: number, waitingPaise: number
  paidPaise: number, toPayPaise: number, paidThisTaxYearPaise: number
}
// Why to look at an order before paying its share: the person's own phone, or a contact or address used before.
export type ShareFlag = 'OWNER' | 'SAME_CONTACT' | 'SAME_ADDRESS'
// The admin order's field `couponShare`: the shop keeps sweetsPaise − sharePaise.
export type OrderShare = { name: string, percent: number, sweetsPaise: number, sharePaise: number, flags: ShareFlag[] }
export type CodePayout = { id: string, amountPaise: number, paidAt: string, voidedAt: string | null }
// GET /api/v1/admin/coupons/:code/statement?month=2026-12. day is when the parcel was sent, or paid while it is not sent.
export type CodeStatement = {
  code: string, month: string
  orders: { number: string, day: string, state: 'sent' | 'waiting' | 'cancelled', sweetsPaise: number, sharePaise: number, flags: ShareFlag[] }[]
  payouts: CodePayout[]
}
