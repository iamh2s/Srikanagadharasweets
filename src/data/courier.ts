import { DELIVERY_REFUSED } from '../../shared/cancelRule'

export const COURIER_NOTE = 'Delivery charge is not included. We will tell you the delivery charge later on WhatsApp and send you a payment link (it adds a 3% online payment fee). ' + DELIVERY_REFUSED
export const COURIER_TICK = 'I understand the delivery charge is paid separately by a link on WhatsApp.'
export const COURIER_TICK_HINT = 'Tick the box above to continue.'

// shortcut: a delivery charge of ₹0 means "the courier charge is sent on WhatsApp after the order" (every zone is Fixed ₹0), so a real
// free delivery cannot be shown; add a per-zone flag the day the shop charges or waives delivery itself again.
export const paidToCourier = (deliveryPaise: number | null | undefined) => deliveryPaise === 0
