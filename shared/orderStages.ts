// Order stages: the read shapes of contract C (docs/api-contracts.md, docs/order-status-spec.md §1).
// The server derives `stage`; the storefront and admin only show it. In precedence order: when more than one fits,
// the first wins.
export const orderStages = ['sent', 'confirmed', 'review', 'processing', 'cancelled', 'timed_out', 'awaiting_quote', 'pending'] as const
export type OrderStage = typeof orderStages[number]

// The labels from the spec's table.
export const customerStageLabels: Record<OrderStage, string> = {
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

// Added to GET /api/v1/orders and /orders/:id. Customer reads never carry the account uid or email.
export type CustomerOrderStageFields = {
  stage: OrderStage
  lastPayment: LastPayment
  // True only in `review` when the payment arrived after the order was cancelled or timed out.
  afterClose: boolean
  cancelledAt: string | null
}

// Added to GET /api/v1/admin/orders and /admin/orders/:id.
export type AdminOrderStageFields = {
  stage: OrderStage
  lastPayment: LastPayment
  account: { uid: string; name: string | null; email: string | null }
  paidAt: string | null
  sentAt: string | null
  // `at` is null for quote orders cancelled before this change.
  cancel: { at: string | null; reason: CancelReason } | null
}

// POST /api/v1/orders/:id/cancel answers this on success, and the same again on a repeat.
export type CancelledOrder = { orderId: string; status: 'CANCELLED'; stage: 'cancelled' }
