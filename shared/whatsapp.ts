// WhatsApp order confirmation (docs/whatsapp-order-messages-spec.md): the admin order field, its states and error codes.
export const whatsAppStates = ['QUEUED', 'SENDING', 'SENT', 'FAILED'] as const
export type WhatsAppState = typeof whatsAppStates[number]
// The only values lastError can hold; never provider text or a raw provider code.
export const whatsAppErrors = ['NOT_WHATSAPP_USER', 'INVALID_NUMBER', 'TEMPLATE_ERROR', 'RATE_LIMITED', 'PROVIDER_ERROR',
  'AUTH_ERROR', 'TIMEOUT', 'NOT_ELIGIBLE', 'GAVE_UP', 'ERASED'] as const
export type WhatsAppError = typeof whatsAppErrors[number]
// null: the customer did not opt in. Opted in with no message row is QUEUED while a message can still come, else FAILED
// with NOT_ELIGIBLE (unpaid and expired) or GAVE_UP (paid more than 24 h ago).
export type OrderWhatsApp = { state: WhatsAppState, lastError: WhatsAppError | null } | null
