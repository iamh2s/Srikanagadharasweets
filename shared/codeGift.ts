// Codes for people (docs/cancel-and-code-owners-spec.md, part 2): a coupon that also earns its person a share.
// Where to pay the person: holder, account and ifsc together, or a UPI ID, or both.
export type CodeBank = { holder: string | null, account: string | null, ifsc: string | null, upi: string | null }
// GET /api/v1/admin/coupons/:code/bank. changedAt is null only when nothing is saved.
export type SavedBank = CodeBank & { changedAt: string | null }

// The admin's view of a code for a person: GET /api/v1/admin/coupons, the field `owner` (null on a normal coupon).
// accountEnd is the last 4 digits; the full details come only from GET /api/v1/admin/coupons/:code/bank, for the store owner.
// toPayPaise is below zero when an order was cancelled or refunded after its share was paid.
export type CodeOwner = {
  name: string, phone: string, email: string | null, percent: number, hasBank: boolean, accountEnd: string | null
  orders: number, sweetsPaise: number, earnedPaise: number, waitingPaise: number
  paidPaise: number, toPayPaise: number, paidThisTaxYearPaise: number
  // The newest payment that is not taken back; null for every admin but the store owner.
  lastPayout: CodePayout | null
  // When the person first signed in on /my-code with this Gmail; no payment before that. A changed address starts again.
  emailVerifiedAt: string | null
  // When the shop last sent "your code is ready" to the address saved now; null: never, or not the store owner.
  codeMessageSentAt: string | null
}
// Why to look at an order before paying its share: the person's own phone, or an address they ordered to with it.
export type ShareFlag = 'OWNER' | 'SAME_ADDRESS'
// The admin order's field `couponShare`: the shop keeps sweetsPaise − sharePaise.
export type OrderShare = { name: string, percent: number, sweetsPaise: number, sharePaise: number, flags: ShareFlag[] }
// verifiedAt: the person pressed "Yes, I got the money" on /my-code. Then it can't be taken back.
// messageSentAt: when the shop last sent "we sent you money" for it; null: never, or not the store owner.
export type CodePayout = { id: string, amountPaise: number, paidAt: string, voidedAt: string | null, verifiedAt: string | null, messageSentAt: string | null }
// What /my-code shows the signed-in person: GET /api/v1/receipt, and the answer of POST /api/v1/receipt/verify with {} (right
// after the sign-in) and of POST /api/v1/receipt/confirm with { id }, a payment's id. Every code whose saved address is the visitor's own Gmail; none: name null and codes [].
// name is the first word of the person's name. verifiedAt: when this Gmail was confirmed. payouts: the newest 12 that count.
export type MyCodes = { name: string | null, codes: {
  code: string, percentOff: number, percent: number, active: boolean, verifiedAt: string | null
  payouts: Omit<CodePayout, 'voidedAt' | 'messageSentAt'>[]
}[] }
// GET /api/v1/admin/coupons/:code/statement?month=2026-12. day is when the delivery was confirmed, or paid until then.
export type CodeStatement = {
  code: string, month: string
  orders: { number: string, day: string, state: 'delivered' | 'waiting' | 'cancelled', sweetsPaise: number, sharePaise: number, flags: ShareFlag[] }[]
  payouts: CodePayout[]
}

/** A person who earns from a code must say so when sharing it: in the message, on /my-code and in the Terms. */
export const EARN_NOTE = 'When you share your code, please write that you earn from it, for example #ad.'
