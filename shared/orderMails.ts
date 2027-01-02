// The checks of an order in the admin (owner, 2 Jan 2027): every email that belongs to it, and whether it went.
export const ORDER_MAILS = ['order_confirmed', 'payment_failed', 'order_cancelled', 'delivery_charge', 'order_on_its_way', 'shop_new_order', 'shop_charge_paid'] as const
export type OrderMailName = typeof ORDER_MAILS[number]
export type OrderMail = {
  mail: OrderMailName
  to: 'customer' | 'shop'
  // sent: the email service took it, not proof that it arrived. not_yet with canSend: it never went, and can go by hand.
  state: 'sent' | 'waiting' | 'failed' | 'not_yet'
  // Only for sent: the table keeps no time for the others.
  at: string | null
  // On failed, and on a waiting one that waits for its next try. ANOTHER_TRY: the payment failed just now, so the customer gets time to try again.
  reason: 'NO_EMAIL' | 'NO_ANSWER' | 'DAY_LIMIT' | 'KEY_REFUSED' | 'GAVE_UP' | 'NOT_FITTING' | 'ANOTHER_TRY' | null
  canSend: boolean
}
// Why the last try to pay failed: a code from our own list, never Razorpay's text.
export type PaymentFailed = { at: string; reason: string }
