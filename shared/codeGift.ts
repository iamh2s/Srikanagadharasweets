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
}
// Why to look at an order before paying its share: the person's own phone, or a contact or address used before.
export type ShareFlag = 'OWNER' | 'SAME_ADDRESS'
// The admin order's field `couponShare`: the shop keeps sweetsPaise − sharePaise.
export type OrderShare = { name: string, percent: number, sweetsPaise: number, sharePaise: number, flags: ShareFlag[] }
// verifiedAt: the person confirmed with the e-mailed code that the money arrived. Then it can't be taken back.
export type CodePayout = { id: string, amountPaise: number, paidAt: string, voidedAt: string | null, verifiedAt: string | null }
// What happened to the e-mail with the code: OFF without a mail sender, NO_ADDRESS without the person's e-mail.
export type PayoutMail = 'SENT' | 'FAILED' | 'OFF' | 'NO_ADDRESS'
// GET /api/v1/admin/coupons/:code/statement?month=2026-12. day is when the parcel was sent, or paid while it is not sent.
export type CodeStatement = {
  code: string, month: string
  orders: { number: string, day: string, state: 'sent' | 'waiting' | 'cancelled', sweetsPaise: number, sharePaise: number, flags: ShareFlag[] }[]
  payouts: CodePayout[]
}
