import { useEffect, useState, type FormEvent } from 'react'
import { PhoneField } from '../components/PhoneField'
import { serverMessage } from '../data/serverMessage'

export type OrderAlert = { phone: string | null; version: number; whatsappOn: boolean }
const route = '/api/v1/admin/order-alert'

async function readAnswer(response: Response, fallback: string): Promise<OrderAlert> {
  const body = await response.json().catch(() => null)
  if (!response.ok || !Number.isSafeInteger(body?.data?.version)) throw new Error(serverMessage(body) ?? fallback)
  return body.data
}

/** Saves the number ('' for none); 'changed' when someone else saved first (409), so nothing was written. */
export async function saveOrderAlert(digits: string, version: number, csrfToken: string): Promise<OrderAlert | 'changed'> {
  const response = await fetch(route, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ phone: digits ? '+91' + digits : null, version }),
  })
  return response.status === 409 ? 'changed' : readAnswer(response, 'The number could not be saved. Please try again.')
}

const spaced = (phone: string) => phone.replace(/^(\+91)(\d{5})/, '$1 $2 ')
export const savedLine = (phone: string | null) => phone
  ? `Saved. New orders go to ${spaced(phone)}.` : 'Saved. No message is sent for new orders.'

/** The box on top of the Orders page: the shop's own number, which gets a WhatsApp message for each paid order. */
export function AdminOrderAlert({ csrfToken }: { csrfToken: string }) {
  const [loaded, setLoaded] = useState<OrderAlert | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    setLoaded(null)
    setError('')
    fetch(route, { cache: 'no-store', signal: request.signal }).then(response => readAnswer(response, 'The number could not be loaded.'))
      .then(value => { if (!request.signal.aborted) setLoaded(value) })
      .catch(failure => { if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : 'The number could not be loaded.') })
    return () => request.abort()
  }, [reload])
  const again = () => setReload(value => value + 1)

  return <section className="ks-admin-panel ks-filters ks-order-alert" aria-labelledby="order-alert-title">
    {!loaded && <h2 id="order-alert-title">New order message</h2>}
    {error && <p role="alert">{error}{' '}<button type="button" className="ks-admin-edit" onClick={again}>Try again</button></p>}
    {!loaded && !error && <p role="status" className="sr-only">Loading the number…</p>}
    {loaded && <OrderAlertForm initial={loaded} csrfToken={csrfToken} reload={again} />}
  </section>
}

/** Folded while a number is saved, open while there is none; after that the person opens and closes it, a save never does. */
export function OrderAlertForm({ initial, csrfToken, reload }: { initial: OrderAlert; csrfToken: string; reload: () => void }) {
  const [digits, setDigits] = useState(initial.phone?.slice(3) ?? '')
  const [version, setVersion] = useState(initial.version)
  const [phone, setPhone] = useState(initial.phone)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [changed, setChanged] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    setNotice('')
    setError('')
    try {
      const saved = await saveOrderAlert(digits, version, csrfToken)
      if (saved === 'changed') return setChanged(true)
      setVersion(saved.version)
      setPhone(saved.phone)
      setNotice(savedLine(saved.phone))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The number could not be saved. Please try again.')
    } finally { setSaving(false) }
  }

  return <details open={!initial.phone}>
    <summary><h2 id="order-alert-title">{`New order message: ${phone ? spaced(phone) : 'no number yet'}`}</h2></summary>
    <p>When a customer pays, we send a WhatsApp message to this number. Leave it empty for no message.</p>
    <form className="ks-form" onSubmit={event => void submit(event)}>
      {!initial.whatsappOn && <p className="ks-admin-note">This starts when WhatsApp is on.</p>}
      <div className="ks-order-alert-row">
        <PhoneField label="WhatsApp number" name="order-alert-phone" pickCountry={false} value={digits}
          onChange={value => { setDigits(value); setNotice('') }} />
        <button type="submit" className="ks-admin-primary" disabled={saving || changed} aria-busy={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
      <p className="ks-admin-status" role="status">{notice}</p>
      {changed && <p role="alert">Someone else changed the number after you opened this page, so nothing was saved.{' '}
        <button type="button" className="ks-admin-edit" onClick={reload}>Reload</button></p>}
      {error && <p role="alert">{error}</p>}
    </form>
  </details>
}
