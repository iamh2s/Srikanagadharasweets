// A local copy until Backend's shared/codeGift.ts is merged; then this file goes.
export type CodeBank = { holder: string | null, account: string | null, ifsc: string | null, upi: string | null }
export type CodeOwner = {
  name: string, phone: string, percent: number, hasBank: boolean, accountEnd: string | null
  orders: number, sweetsPaise: number, earnedPaise: number, waitingPaise: number
  paidPaise: number, toPayPaise: number, paidThisTaxYearPaise: number
}
