// WhatsApp order confirmation (docs/whatsapp-order-messages-spec.md): the admin order field and its states.
export const whatsAppStates = ['QUEUED', 'SENDING', 'SENT', 'FAILED'] as const
export type WhatsAppState = typeof whatsAppStates[number]
// null: the customer did not opt in, or nothing was queued. lastError is a short code, never provider text.
export type OrderWhatsApp = { state: WhatsAppState, lastError: string | null } | null
