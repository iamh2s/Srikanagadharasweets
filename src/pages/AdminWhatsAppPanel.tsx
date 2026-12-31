import { useState } from 'react'
import { mailed, sentChat, type OrderEmails, type SentAs } from './AdminCourierCharge'

const messages = [
  { key: 'order_confirmed', label: 'Send order confirmed' },
  { key: 'order_cancelled', label: 'Send order cancelled' },
  { key: 'delivery_charge', label: 'Send delivery charge' },
] as const
type Key = typeof messages[number]['key']
type Status = 'queued' | 'sent' | 'failed'
export type WhatsAppMessages = {
  enabled: boolean; optedIn: boolean; allowed: Record<Key, boolean>; status: Partial<Record<Key | 'order_on_its_way', Status>>
}
const onItsWay: Record<Status, string> = { queued: 'going out', sent: 'sent ✓', failed: 'not sent' }

const REFUSALS: Record<string, string> = {
  WHATSAPP_OFF: 'WhatsApp messages are switched off.',
  NO_WHATSAPP_OPT_IN: 'The customer did not tick the WhatsApp box at checkout. Use the WhatsApp button above.',
  NOT_ALLOWED_NOW: 'This message can\'t be sent for this order now.',
  ALREADY_SENT: 'Already sent.',
}
export const refusalText = (code: unknown) => typeof code === 'string' ? REFUSALS[code] : undefined
const statusText = (status?: Status) => status === 'queued' ? 'Sending…' : status === 'sent' ? 'Sent ✓' : status === 'failed' ? 'Failed' : 'Not sent'
const whyOff = (wa: WhatsAppMessages) => wa.optedIn ? '' : REFUSALS.NO_WHATSAPP_OPT_IN

/** The server answers 202 once the message is queued; a refusal becomes the plain sentence above. */
export async function sendWhatsApp(orderId: string, message: Key, csrfToken: string) {
  const response = await fetch(`/api/v1/admin/orders/${orderId}/whatsapp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken }, body: JSON.stringify({ message }),
  })
  if (response.status === 202) return
  const body = await response.json().catch(() => null)
  throw new Error(refusalText(body?.error?.code) ?? body?.error?.message ?? 'The message could not be sent.')
}

const isPanel = (value: unknown): value is WhatsAppMessages => typeof value === 'object' && value !== null && 'allowed' in value && 'status' in value

/** On an order: send the order confirmed, order cancelled or delivery charge message to the customer on WhatsApp. */
export function AdminWhatsAppPanel({ order, csrfToken, refresh }: {
  order: { reference: string; recipient?: string; contact?: string; dispatch?: SentAs | null; cancel?: object | null; whatsappMessages?: unknown; emails?: OrderEmails }
  csrfToken: string; refresh: () => void
}) {
  const [sending, setSending] = useState<Key | null>(null)
  const [done, setDone] = useState<Partial<Record<Key, Status>>>({})
  const [result, setResult] = useState('')
  const wa = order.whatsappMessages
  // While WhatsApp is off the customer gets email, so no send buttons.
  if (!isPanel(wa) || !wa.enabled) return null
  const off = whyOff(wa)
  const statusOf = (key: Key) => done[key] ?? wa.status[key]
  // The server's own message on "Mark as sent".
  const way = wa.status.order_on_its_way
  const chat = way === 'failed' && !order.cancel && !mailed(order.emails, 'order_on_its_way') && sentChat(order, order.dispatch?.courier ?? null, order.dispatch?.tracking ?? null)

  async function send(key: Key) {
    if (!window.confirm('Send this message to the customer on WhatsApp?')) return
    setSending(key); setResult('')
    try {
      await sendWhatsApp(order.reference, key, csrfToken)
      setDone(current => ({ ...current, [key]: 'queued' }))
      setResult('The message is on its way.')
      refresh()
    } catch (err) { setResult(err instanceof Error ? err.message : 'The message could not be sent.') }
    finally { setSending(null) }
  }

  return <section className="ks-admin-whatsapp" aria-labelledby={'wa-' + order.reference}>
    <h3 id={'wa-' + order.reference}>WhatsApp messages</h3>
    {off && <p className="ks-field-hint">{off}</p>}
    <ul>{messages.map(({ key, label }) => {
      const status = statusOf(key)
      const canSend = !off && wa.allowed[key] && status !== 'queued' && status !== 'sent' && sending === null
      return <li key={key}><button type="button" className="ks-admin-edit" disabled={!canSend} onClick={() => void send(key)}>{label}</button>
        <span>{statusText(status)}</span></li>
    })}</ul>
    {way && <p>On its way: {onItsWay[way]}{chat && <> <a href={chat} className="ks-admin-edit ks-courier-link" target="_blank" rel="noopener noreferrer">Tell the customer on WhatsApp</a></>}</p>}
    <p aria-live="polite">{result}</p>
  </section>
}
