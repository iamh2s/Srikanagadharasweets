import { WhatsAppOptIn } from './WhatsAppOptIn'
import { INDIA_ONLY_TEXT } from '../data/whatsappVerify'

export const whatsappTickLabel = 'This is my WhatsApp number. Send me updates about this request here.'

// The checkout's own box with the request wording. Unticked by default; the form reads it as whatsapp-opt-in.
// WhatsApp works for +91 numbers only, so a ticked box with another country says so.
export function WhatsAppTick({ checked, onChange, notIndia = false }: { checked: boolean; onChange: (checked: boolean) => void; notIndia?: boolean }) {
  return <>
    <WhatsAppOptIn offered checked={checked} change={onChange} label={whatsappTickLabel} hint="Only messages about this request, from Sri Kanagadhara Sweets." />
    {checked && notIndia && <p role="status" className="ks-field-error">{INDIA_ONLY_TEXT}</p>}
  </>
}
