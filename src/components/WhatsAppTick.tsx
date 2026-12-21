export const whatsappTickLabel = 'This is my WhatsApp number. Send me updates about this request here.'

// Unticked by default; the form reads it as whatsapp-opt-in and sends whatsappOptIn true or false.
export function WhatsAppTick() {
  return <label className="ks-whatsapp-tick"><input type="checkbox" name="whatsapp-opt-in" />{whatsappTickLabel}</label>
}
