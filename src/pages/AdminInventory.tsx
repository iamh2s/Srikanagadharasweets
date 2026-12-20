import { useEffect, useState, type FormEvent } from 'react'
import { digitsOnly, keepClean } from '../data/numberInput'
import { Field, RequiredNote } from '../components/Field'

type InventoryItem = { id: number; sku: string; name: string; stock: number | null; reserved: number }

export function AdminInventory({ csrfToken }: { csrfToken: string }) {
  const [date, setDate] = useState(() => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' }))
  const [cursor, setCursor] = useState<string | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [items, setItems] = useState<InventoryItem[] | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState<number | null>(null)

  useEffect(() => {
    if (!date) return
    const request = new AbortController()
    const query = new URLSearchParams({ date })
    if (cursor) query.set('cursor', cursor)
    setItems(null)
    setError('')
    fetch('/api/v1/admin/inventory?' + query, { cache: 'no-store', signal: request.signal }).then(async response => {
      if (!response.ok) throw new Error('Inventory could not be loaded.')
      const body = await response.json()
      if (!request.signal.aborted) {
        setItems(body.data)
        setNext(body.nextCursor)
      }
    }).catch(() => { if (!request.signal.aborted) setError('Inventory could not be loaded.') })
    return () => request.abort()
  }, [date, cursor, reload])

  /** Set stock with a number, or remove the day's stock record when stock is undefined. */
  async function changeStock(item: InventoryItem, stock?: number) {
    if (!date || pending !== null) return
    if (stock === undefined && !window.confirm('Remove stock for ' + item.sku + ' on ' + date + '?')) return
    setPending(item.id)
    setError('')
    setNotice('')
    try {
      const response = await fetch('/api/v1/admin/inventory/' + item.id + (stock === undefined ? '?' + new URLSearchParams({ date }) : ''), {
        method: stock === undefined ? 'DELETE' : 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
        body: stock === undefined ? undefined : JSON.stringify({ date, stock }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new Error(body?.error?.message ?? 'Inventory could not be saved.')
      }
      if (stock === undefined) {
        if (response.status !== 204) throw new Error('Inventory removal could not be confirmed.')
        setNotice('Stock removed for ' + item.sku + '.')
      } else {
        const { data } = await response.json()
        if (data?.stock !== stock) throw new Error('Inventory update could not be confirmed.')
        setNotice('Stock saved for ' + item.sku + '.')
      }
      setReload(value => value + 1)
    } catch (error) { setError(error instanceof Error ? error.message : 'Inventory could not be saved.') }
    finally { setPending(null) }
  }

  function save(event: FormEvent<HTMLFormElement>, item: InventoryItem) {
    event.preventDefault()
    const form = event.currentTarget
    const input = form.elements.namedItem('stock')
    if (!(input instanceof HTMLInputElement) || !form.reportValidity()) return
    const stock = Number(input.value)
    if (stock < item.reserved || stock > 100000) { setError(`Enter a stock from ${item.reserved} to 100000.`); return }
    void changeStock(item, stock)
  }

  return <section className="ks-admin-panel">
    <div className="ks-admin-panel-title"><h2>Dispatch inventory</h2></div>
    <div className="ks-admin-tools"><label>Dispatch date<input className="ks-control" type="date" value={date} disabled={pending !== null}
      onChange={event => { setNotice(''); setCursor(null); setDate(event.target.value) }} /></label></div>
    {date && items?.length ? <RequiredNote /> : null}
    <p className="ks-admin-status" role="status">{notice}</p>
    {error && <p role="alert">{error}</p>}
    {date && !items && !error && <p role="status">Loading inventory…</p>}
    {date && items?.length === 0 && <p className="ks-admin-empty">No active variants found.</p>}
    {date && items?.map(item => <article className="ks-admin-row" key={item.id}>
      <div><small>{item.sku}</small><h3>{item.name}</h3>
        <p>{item.stock === null ? 'Stock has not been set.' : (Math.max(0, item.stock - item.reserved) + ' available')} · {item.reserved} reserved</p>
      </div>
      <form className="ks-admin-tools" onSubmit={event => void save(event, item)}>
        <Field label="Stock">
          <input name="stock" inputMode="numeric" pattern="[0-9]{1,6}" maxLength={20} autoComplete="off" data-error="Enter the stock as a whole number" onChange={keepClean(text => digitsOnly(text, 6))}
            required aria-label={'Stock for ' + item.sku} defaultValue={item.stock ?? undefined} />
        </Field>
        <button type="submit" className="ks-admin-edit" disabled={pending !== null} aria-busy={pending === item.id}>
          {pending === item.id ? 'Saving…' : item.stock === null ? 'Set stock' : 'Save stock'}
        </button>
        {item.stock !== null && <button type="button" className="ks-admin-edit ks-admin-remove" disabled={pending !== null || item.reserved > 0}
          onClick={() => void changeStock(item)}>Remove stock</button>}
      </form>
    </article>)}
    {date && items && <div className="ks-admin-tools">
      {cursor && <button className="ks-admin-edit" disabled={pending !== null} onClick={() => setCursor(null)}>First page</button>}
      {next && <button className="ks-admin-edit" disabled={pending !== null} onClick={() => setCursor(next)}>Next page</button>}
    </div>}
  </section>
}
