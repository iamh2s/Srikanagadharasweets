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
  // When the person confirmed the e-mail address, signed in with that Gmail; no payment before that. A changed address starts again.
  emailVerifiedAt: string | null
  // The key of that link (/received#<key>): only for the store owner, and only until the address is confirmed.
  emailKey: string | null
}
// Why to look at an order before paying its share: the person's own phone, or an address they ordered to with it.
export type ShareFlag = 'OWNER' | 'SAME_ADDRESS'
// The admin order's field `couponShare`: the shop keeps sweetsPaise − sharePaise.
export type OrderShare = { name: string, percent: number, sweetsPaise: number, sharePaise: number, flags: ShareFlag[] }
// verifiedAt: the person pressed "Yes, I got the money" on the page behind their link. Then it can't be taken back.
export type CodePayout = { id: string, amountPaise: number, paidAt: string, voidedAt: string | null, verifiedAt: string | null }
// What that page shows: POST /api/v1/receipt and /api/v1/receipt/confirm with { id }, a payment's id or an
// emailKey from the link. name is the first word of the person's name.
export type Receipt =
  | { kind: 'payment', name: string, amountPaise: number, code: string, paidAt: string, verifiedAt: string | null }
  | { kind: 'email', name: string, code: string, verifiedAt: string | null }
// GET /api/v1/admin/coupons/:code/statement?month=2026-12. day is when the parcel was sent, or paid while it is not sent.
export type CodeStatement = {
  code: string, month: string
  orders: { number: string, day: string, state: 'sent' | 'waiting' | 'cancelled', sweetsPaise: number, sharePaise: number, flags: ShareFlag[] }[]
  payouts: CodePayout[]
}

/** A person who earns from a code must say so when sharing it: in the e-mail, on the page after the yes, and in the Terms. */
export const EARN_NOTE = 'When you share your code, please write that you earn from it, for example #ad.'
