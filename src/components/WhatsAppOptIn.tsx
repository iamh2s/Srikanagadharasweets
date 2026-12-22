import type { ReactNode } from 'react'
import './WhatsAppOptIn.css'

// The WhatsApp box one way everywhere: the checkout and the Contact and help forms show this same box, hint and code area.
// Shown only while the server offers WhatsApp messages and the order is not a gift (a request form is never a gift).
export function WhatsAppOptIn({ offered, gift = false, checked, change, label = 'This is my WhatsApp number. Send my order confirmation, delivery charge link and order updates here.',
  hint = 'Only messages about this order, from Sri Kanagadhara Sweets.', verify }: {
  offered: boolean; gift?: boolean; checked: boolean; change: (checked: boolean) => void; label?: string; hint?: string; verify?: ReactNode
}) {
  if (!offered || gift) return null
  return <div className="cc-whatsapp">
    <label className="cc-check"><input name="whatsapp-opt-in" type="checkbox" checked={checked} aria-describedby="whatsapp-opt-in-hint"
      onChange={e => change(e.target.checked)} />{label}</label>
    <p id="whatsapp-opt-in-hint" className="ks-field-hint">{hint}</p>
    {checked && verify}
  </div>
}
