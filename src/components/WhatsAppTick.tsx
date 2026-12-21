import { INDIA_ONLY_TEXT } from '../data/whatsappVerify'

export const whatsappTickLabel = 'This is my WhatsApp number. Send me updates about this request here.'

// Unticked by default; the form reads it as whatsapp-opt-in and sends whatsappOptIn true or false.
// WhatsApp works for +91 numbers only, so a ticked box with another country says so.
export function WhatsAppTick({ checked, onChange, notIndia = false }: { checked: boolean; onChange: (checked: boolean) => void; notIndia?: boolean }) {
  return <>
    <label className="ks-whatsapp-tick"><input type="checkbox" name="whatsapp-opt-in" checked={checked} onChange={event => onChange(event.target.checked)} />{whatsappTickLabel}</label>
    {checked && notIndia && <p role="status" className="ks-field-error">{INDIA_ONLY_TEXT}</p>}
  </>
}
