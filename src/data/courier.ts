export const COURIER_NOTE = 'Delivery charge is not included. After you order, we’ll WhatsApp you the courier charge with a payment link (usually ₹50–₹90 plus a 3% online payment fee).'
export const COURIER_TICK = 'I understand the delivery charge is paid separately by a link on WhatsApp.'
export const COURIER_TICK_HINT = 'Tick the box above to continue.'
export const COURIER_WHATSAPP = 'We’ll WhatsApp you the courier charge and a payment link.'

// shortcut: a delivery charge of ₹0 means "the courier charge is sent on WhatsApp after the order" (every zone is Fixed ₹0), so a real
// free delivery cannot be shown; add a per-zone flag the day the shop charges or waives delivery itself again.
export const paidToCourier = (deliveryPaise: number | null | undefined) => deliveryPaise === 0
