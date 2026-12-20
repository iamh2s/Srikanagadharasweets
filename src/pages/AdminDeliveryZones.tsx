import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Field } from '../components/Field'
import { reportFieldError } from '../data/formValidation'
import { decimalOnly, digitsOnly } from '../data/numberInput'
import { formatOfferPrice } from '../data/specialOfferClient'

export type ZoneMode = 'FIXED' | 'QUOTE' | 'CLOSED'
export type DeliveryZone = {
  id: string; name: string; mode: ZoneMode; chargePaise: number | null; minDays: number | null; maxDays: number | null
  open: boolean; version: number; updatedAt: string | null
}
type Draft = { mode: ZoneMode; charge: string; minDays: string; maxDays: string }
type ZoneInput = { mode: ZoneMode; chargePaise: number | null; minDays: number | null; maxDays: number | null }

/** Rupees as typed ("60" or "60.50") in paise; null for an empty box (closed); undefined when it isn't ₹0 to ₹5,000. */
export function rupeesToPaise(text: string): number | null | undefined {
  const value = text.trim()
  if (!value) return null
  const match = /^(\d{1,4})(?:\.(\d{1,2}))?$/.exec(value)
  if (!match) return
  const paise = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
  return paise <= 500_000 ? paise : undefined
}
const rupees = (paise: number | null) => paise === null ? '' : paise % 100 ? (paise / 100).toFixed(2) : String(paise / 100)
const days = (text: string) => !text.trim() ? null : /^\d{1,2}$/.test(text.trim()) && Number(text) <= 30 ? Number(text) : undefined

/** What to send for a zone, or the field to fix and why. The server checks the same rules and has the last word. */
export function zoneInput(id: string, draft: Draft): { input: ZoneInput } | { field: keyof Draft; problem: string } {
  const { mode } = draft
  // Only a fixed charge is stored: "Shop confirms" and "Closed" send none, whatever the hidden box held.
  const chargePaise = mode === 'FIXED' ? rupeesToPaise(draft.charge) : null
  if (chargePaise === undefined || (mode === 'FIXED' && chargePaise === null)) return { field: 'charge', problem: 'Enter a charge from ₹0 to ₹5,000, such as 60 or 60.50.' }
  if (id === 'local') return { input: { mode, chargePaise, minDays: null, maxDays: null } }
  const minDays = days(draft.minDays), maxDays = days(draft.maxDays)
  if (minDays === undefined) return { field: 'minDays', problem: 'Enter whole days from 0 to 30.' }
  if (maxDays === undefined) return { field: 'maxDays', problem: 'Enter whole days from 0 to 30.' }
  if ((minDays === null) !== (maxDays === null)) return { field: minDays === null ? 'minDays' : 'maxDays', problem: 'Enter both delivery days, or neither.' }
  if (minDays !== null && minDays > maxDays!) return { field: 'maxDays', problem: 'The latest day can’t be before the earliest.' }
  if (chargePaise !== null && minDays === null) return { field: 'minDays', problem: 'Set the delivery days before opening this zone.' }
  return { input: { mode, chargePaise, minDays, maxDays } }
}

export async function fetchDeliveryZones(signal?: AbortSignal): Promise<DeliveryZone[]> {
  const response = await fetch('/api/v1/admin/delivery-zones', { cache: 'no-store', signal })
  const body = await response.json().catch(() => null)
  if (!response.ok || !Array.isArray(body?.data)) throw new Error(body?.error?.message ?? 'The delivery charges could not be loaded.')
  return body.data
}

/** Saves one zone: the saved row, or 'changed' when someone else saved it first (nothing was written). */
export async function saveDeliveryZone(id: string, input: ZoneInput, version: number, csrfToken: string): Promise<DeliveryZone | 'changed'> {
  const response = await fetch('/api/v1/admin/delivery-zones/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ ...input, version }),
  })
  const body = await response.json().catch(() => null)
  if (response.status === 409 && body?.error?.code === 'VERSION_CONFLICT') return 'changed'
  if (!response.ok || !body?.data) throw new Error(body?.error?.message ?? 'This zone could not be saved.')
  return body.data
}

export function DeliveryZonesAdmin({ csrfToken }: { csrfToken: string }) {
  const [zones, setZones] = useState<DeliveryZone[] | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  // The zone whose save lost to someone else's: it shows the newest values and says why.
  const [conflict, setConflict] = useState('')
  useEffect(() => {
    const request = new AbortController()
    setError('')
    fetchDeliveryZones(request.signal).then(rows => { if (!request.signal.aborted) setZones(rows) })
      .catch(failure => { if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : 'The delivery charges could not be loaded.') })
    return () => request.abort()
  }, [reload])

  return <section className="ks-admin-panel" aria-labelledby="delivery-zones-title">
    <div className="ks-admin-panel-title"><h2 id="delivery-zones-title">Delivery charges</h2></div>
    <div className="ks-admin-zones">
      <p className="ks-field-hint">Each PIN code is in one of these zones, by distance from the shop. Fixed charge: shoppers pay it at checkout.
        Shop confirms: shoppers order without paying, and you send each order's delivery charge from Delivery quotes. Closed: shoppers
        are asked to call the shop. Days count from dispatch to delivery.</p>
      {error && <p role="alert">{error}{' '}<button type="button" className="ks-admin-edit" onClick={() => setReload(value => value + 1)}>Try again</button></p>}
      {!zones && !error && <p role="status">Loading the delivery charges…</p>}
      {/* A row is new only when its loaded version changes, so a reload after a conflict keeps the other rows' edits. */}
      {zones && <ol>{zones.map(zone => <li key={zone.id + ':' + zone.version}>
        <ZoneForm zone={zone} csrfToken={csrfToken} conflict={conflict === zone.id}
          changed={() => { setConflict(zone.id); setReload(value => value + 1) }} />
      </li>)}</ol>}
    </div>
  </section>
}

/** One zone's charge and days, saved on their own. */
export function ZoneForm({ zone: loaded, csrfToken, conflict, changed }: {
  zone: DeliveryZone; csrfToken: string; conflict: boolean; changed: () => void
}) {
  const [zone, setZone] = useState(loaded)
  const local = zone.id === 'local'
  const [draft, setDraft] = useState<Draft>({ mode: zone.mode, charge: rupees(zone.chargePaise), minDays: zone.minDays?.toString() ?? '', maxDays: zone.maxDays?.toString() ?? '' })
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const alert = useRef<HTMLParagraphElement>(null)
  // After a conflict this form is new, with the newest values: the reason takes focus so it is read, until the next save.
  const [lost, setLost] = useState(conflict)
  useEffect(() => { if (conflict) alert.current?.focus() }, [conflict])
  const name = (field: keyof Draft) => `zone-${zone.id}-${field}`
  const change = (field: keyof Draft) => (value: string) => { setDraft(current => ({ ...current, [field]: value })); setNotice('') }
  const modes: [ZoneMode, string][] = [['FIXED', 'Fixed charge'], ['QUOTE', 'Shop confirms'], ['CLOSED', 'Closed']]

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const result = zoneInput(zone.id, draft)
    if ('problem' in result) return reportFieldError(event.currentTarget, name(result.field), result.problem)
    setSaving(true)
    setLost(false)
    setNotice('')
    setError('')
    try {
      const row = await saveDeliveryZone(zone.id, result.input, zone.version, csrfToken)
      if (row === 'changed') return changed()
      setZone(row)
      setNotice(row.mode === 'FIXED' ? `Saved. Open at ${formatOfferPrice(row.chargePaise!)}.`
        : row.mode === 'QUOTE' ? 'Saved. The shop confirms each order’s delivery charge.' : 'Saved. Closed: shoppers are asked to call the shop.')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'This zone could not be saved.')
    } finally { setSaving(false) }
  }

  return <form className="ks-form ks-admin-zone" aria-labelledby={`zone-${zone.id}-title`} onSubmit={event => void submit(event)}>
    <div className="ks-admin-zone-head">
      <h3 id={`zone-${zone.id}-title`}>{zone.name}</h3>
      <span className="ks-admin-pill">{zone.mode === 'QUOTE' ? 'Shop confirms' : zone.open ? 'Open' : 'Closed'}</span>
    </div>
    {lost && <p role="alert" ref={alert} tabIndex={-1}>Someone else changed this zone after you opened it, so nothing was saved. These are the newest values.</p>}
    <div className="ks-admin-zone-fields">
      <fieldset className="ks-admin-choices" disabled={saving}>
        <legend>Delivery charge</legend>
        {modes.map(([mode, label]) => <label key={mode}>
          <input type="radio" name={name('mode')} value={mode} checked={draft.mode === mode} onChange={() => change('mode')(mode)} /><span>{label}</span>
        </label>)}
      </fieldset>
      {draft.mode === 'FIXED' && <Field label="Charge (₹)">
        <input name={name('charge')} inputMode="decimal" autoComplete="off" value={draft.charge} disabled={saving} onChange={event => change('charge')(decimalOnly(event.target.value))} />
      </Field>}
      {local ? <p className="ks-field-hint">Delivered by the shop on the chosen day, morning or afternoon.</p> : <>
        <Field label="Earliest day">
          <input name={name('minDays')} inputMode="numeric" autoComplete="off" value={draft.minDays} disabled={saving} onChange={event => change('minDays')(digitsOnly(event.target.value))} />
        </Field>
        <Field label="Latest day">
          <input name={name('maxDays')} inputMode="numeric" autoComplete="off" value={draft.maxDays} disabled={saving} onChange={event => change('maxDays')(digitsOnly(event.target.value))} />
        </Field>
      </>}
      <button type="submit" className="ks-admin-primary" disabled={saving} aria-busy={saving}>{saving ? 'Saving…' : 'Save'}<span className="sr-only">: {zone.name}</span></button>
    </div>
    <p className="ks-admin-status" role="status">{notice}</p>
    {error && <p role="alert">{error}</p>}
  </form>
}
