export const COURIER_NOTE = 'Delivery: paid to the courier when it arrives (about ₹50–₹90, depends on where you live)'
export const COURIER_TICK = 'I understand the delivery charge is not included and I pay it to the courier.'
export const COURIER_TICK_HINT = 'Tick the box above to continue.'
export const COURIER_WHATSAPP = 'We confirm your order on WhatsApp.'

// shortcut: a delivery charge of ₹0 means "the courier is paid on arrival" (the owner sets every zone to Fixed ₹0), so a real free
// delivery cannot be shown; add a per-zone flag the day the shop charges or waives delivery itself again.
export const paidToCourier = (deliveryPaise: number | null | undefined) => deliveryPaise === 0
