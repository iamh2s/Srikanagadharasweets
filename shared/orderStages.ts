import type { CancelledBy } from './cancelRule.js'

// Order stages: the read shapes of contract C (docs/api-contracts.md, docs/order-status-spec.md §1).
// The server derives `stage`; the storefront and admin only show it. In precedence order: when more than one fits,
// the first wins.
export const orderStages = ['delivered', 'sent', 'confirmed', 'review', 'processing', 'cancelled', 'timed_out', 'awaiting_quote', 'pending'] as const
export type OrderStage = typeof orderStages[number]

// The labels from the spec's table.
export const customerStageLabels: Record<OrderStage, string> = {
  delivered: 'Delivered',
  sent: 'Sent',
  confirmed: 'Order confirmed',
  review: 'Processing: checking your payment',
  processing: 'Processing: checking your payment',
  cancelled: 'Order cancelled',
  timed_out: 'Order not confirmed: time ran out',
  awaiting_quote: 'Waiting for the delivery charge',
  pending: 'Payment pending',
}
export const adminStageLabels: Record<OrderStage, string> = {
  delivered: 'Delivered',
  sent: 'Sent',
  confirmed: 'Confirmed',
  review: 'Payment review',
  processing: 'Processing',
  cancelled: 'Cancelled',
  timed_out: 'Timed out',
  awaiting_quote: 'Awaiting quote',
  pending: 'Pending',
}

export type LastPayment = 'failed' | null
export type CancelReason = 'customer' | 'not_deliverable' | 'customer_asked'

// The money of a paid order that is cancelled or got money back. A refund that failed still counts as on its way to the
// customer: the shop owes it until "Try again" works. keptPaise is null while the order goes on.
// The delivery fields: a delivery charge paid on its own link that goes back as well, and when Razorpay took the refund (null: not
// yet). Only in the customer's order, and only when one goes back.
export type OrderMoney = { paidPaise: number; refundPaise: number; keptPaise: number | null; refundState: 'on_its_way' | 'done'
  deliveryBackPaise?: number; deliveryBackAt?: string | null }
export type AdminRefund = { id: string; amountPaise: number; state: 'UNCONFIRMED' | 'PENDING' | 'PROCESSED' | 'FAILED'; createdAt: string }

// POST /api/v1/admin/refunds. `cancel` also cancels the paid order; only then may amountPaise be 0.
export type RefundRequest = {
  orderId: string
  amountPaise: number
  reason: 'CUSTOMER_REQUEST' | 'DUPLICATE_CHARGE' | 'ORDER_ISSUE' | 'OTHER'
  cancel?: CancelledBy
}

// Added to GET /api/v1/orders and /orders/:id. Customer reads never carry the account uid or email.
export type CustomerOrderStageFields = {
  stage: OrderStage
  lastPayment: LastPayment
  // True only in `review` when the payment arrived after the order was cancelled or timed out.
  afterClose: boolean
  cancelledAt: string | null
  // Missing from an older server; null when no money went back and the order goes on, and on every order not paid.
  money?: OrderMoney | null
}

// Added to GET /api/v1/admin/orders and /admin/orders/:id.
export type AdminOrderStageFields = {
  stage: OrderStage
  lastPayment: LastPayment
  account: { uid: string; name: string | null; email: string | null }
  paidAt: string | null
  sentAt: string | null
  // When the customer's code confirmed the delivery. Missing from an older server.
  deliveredAt?: string | null
  // `at` is null for quote orders cancelled before this change.
  // The amounts are set only on a paid order. missingPaise above 0: a refund failed and this much has not been sent again.
  cancel: { at: string | null; reason: CancelReason; refundPaise?: number | null; keptPaise?: number | null; missingPaise?: number | null } | null
  // Refunds of the order's own payment, oldest first, the failed ones included. Missing from an older server.
  refunds?: AdminRefund[]
}

// POST /api/v1/orders/:id/cancel answers this on success, and the same again on a repeat.
export type CancelledOrder = { orderId: string; status: 'CANCELLED'; stage: 'cancelled' }
