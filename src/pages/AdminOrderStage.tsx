import { adminStageLabels, orderStages, type AdminOrderStageFields, type OrderStage } from '../../shared/orderStages'
import { landingOf } from '../data/orderStage'

// What the admin's orders list shows about an order's stage (contract C). The server derives the stage and filters by it;
// nothing here works the stage out or filters rows in the browser.

export type AdminOrderMetaOrder = Partial<AdminOrderStageFields> & {
  reference: string; orderStatus?: string; providerOrderId?: string | null; providerPaymentId?: string | null
}

const when = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
const istTime = (iso: string) => when.format(new Date(iso)) + ' IST'
const cancelReasons = { customer: 'by the customer', not_deliverable: 'by the shop', customer_asked: 'customer asked' } as const

export const adminOrderLabel = (order: Pick<AdminOrderMetaOrder, 'stage' | 'orderStatus'>) =>
  landingOf(order.stage) !== 'unknown' ? adminStageLabels[order.stage as OrderStage] : order.orderStatus ?? 'Payment verified'

export const adminStageOptions: { value: '' | OrderStage; label: string }[] = [
  { value: '', label: 'All stages' }, ...orderStages.map(stage => ({ value: stage, label: adminStageLabels[stage] })),
]
// Only a real stage goes to the server; anything else sends nothing (the server answers 400 INVALID_QUERY to a bad value).
export const stageFilterParam = (value: string) => ((orderStages as readonly string[]).includes(value) ? value : null)

export function AdminOrderStagePill({ order }: { order: Pick<AdminOrderMetaOrder, 'stage' | 'orderStatus'> }) {
  return <span className="ks-admin-pill">{adminOrderLabel(order)}</span>
}

// The reference the customer sees, the full id, who ordered, and the times that matter. Delivery details and the Razorpay ids
// stay in the existing details list beneath.
// part: "reference" is the small grey id, "status" is the pill and the times; no part shows both (the order list puts them in two columns).
export function AdminOrderMeta({ order, part }: { order: AdminOrderMetaOrder; part?: 'reference' | 'status' }) {
  const { account, paidAt, sentAt, deliveredAt, cancel } = order
  const hasTimes = Boolean(account || order.stage || cancel)
  return <>
    {part !== 'status' && <small>{/^[a-f0-9-]{36}$/i.test(order.reference) ? `Reference ${order.reference.slice(0, 8).toUpperCase()} · ${order.reference}` : `Reference ${order.reference}`}</small>}
    {part !== 'reference' && <>
    <span className="ks-admin-pill">{adminOrderLabel(order)}</span>
    {hasTimes && <dl className="ks-admin-order-details">
      {account && <><dt>Customer account</dt><dd>{account.name} · {account.email} · {account.uid}</dd></>}
      {order.stage && <>
        <dt>Paid</dt><dd>{paidAt ? istTime(paidAt) : 'Not paid'}</dd>
        <dt>Sent</dt><dd>{sentAt ? istTime(sentAt) : 'Not sent yet'}</dd>
        {deliveredAt && <><dt>Delivered</dt><dd>{istTime(deliveredAt)}</dd></>}
      </>}
      {cancel && <><dt>Cancelled</dt><dd>{cancel.at ? istTime(cancel.at) : 'time not recorded'} ({cancelReasons[cancel.reason]})</dd></>}
    </dl>}
    </>}
  </>
}
