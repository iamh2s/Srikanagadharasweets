// A local copy until Backend's shared/codeGift.ts is merged; then this file goes.
export type CodeBank = { holder: string | null, account: string | null, ifsc: string | null, upi: string | null }
/** The bank details as GET /admin/coupons/:code/bank gives them: changedAt says when they were last changed. */
export type CodeBankLook = CodeBank & { changedAt: string }
export type CodeOwner = {
  name: string, phone: string, email: string | null, percent: number, hasBank: boolean, accountEnd: string | null
  orders: number, sweetsPaise: number, earnedPaise: number, waitingPaise: number
  paidPaise: number, toPayPaise: number, paidThisTaxYearPaise: number
}
