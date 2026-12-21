import { useState } from 'react'
import { gramsText, manualGrams } from '../data/stockLeft'
import type { Product } from '../pages/ModulePages'

type Choice = 'always' | 'one' | 'five' | 'manual' | 'out'
const chips: { choice: Choice; label: string; grams?: number | null }[] = [
  { choice: 'always', label: 'Always available', grams: null }, { choice: 'one', label: 'Only 1 kg left', grams: 1000 },
  { choice: 'five', label: 'Only 5 kg left', grams: 5000 }, { choice: 'manual', label: 'Manual' }, { choice: 'out', label: 'Out of stock', grams: 0 },
]
const choiceOf = (grams: number | null): Choice => grams === null ? 'always' : grams === 1000 ? 'one' : grams === 5000 ? 'five' : grams === 0 ? 'out' : 'manual'
const nowText = (grams: number | null) => grams === null ? 'always available' : grams === 0 ? 'out of stock' : gramsText(grams) + ' left'

/** One strict PATCH; the answer must be the amount that was sent. */
export async function saveStockLeft(productId: number, grams: number | null, csrfToken: string) {
  const response = await fetch(`/api/v1/admin/products/${productId}/stock-left`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ grams }),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || body?.data?.stockLeftGrams !== grams) throw new Error(body?.error?.message ?? 'Stock could not be saved.')
  return grams
}

/** How much of a sweet is left: always available, a set amount, or out. It runs down by itself as orders use it; this sets the start. */
export function ProductStock({ product, csrfToken }: { product: Pick<Product, 'id' | 'stockLeftGrams'>; csrfToken: string }) {
  const [left, setLeft] = useState<number | null>(product.stockLeftGrams ?? null)
  const [choice, setChoice] = useState<Choice>(choiceOf(left))
  const [amount, setAmount] = useState(left && choiceOf(left) === 'manual' ? String(Number((left / 1000).toFixed(3))) : '')
  const [unit, setUnit] = useState<'kg' | 'g'>('kg')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function save(grams: number | null, next: Choice) {
    setPending(true); setError('')
    try { setLeft(await saveStockLeft(product.id, grams, csrfToken)); setChoice(next) }
    catch (err) { setError(err instanceof Error ? err.message : 'Stock could not be saved.') }
    finally { setPending(false) }
  }
  const saveManual = () => {
    const grams = manualGrams(amount, unit)
    if (grams === null) return setError('Enter an amount above 0.')
    void save(grams, choiceOf(grams))
  }
  return <fieldset className="ks-admin-stock" disabled={pending}>
    <legend>Stock</legend>
    <div className="ks-admin-chips">{chips.map(({ choice: value, label, grams }) =>
      <label key={value} className="ks-admin-chip"><input type="radio" name={'stock-' + product.id} value={value} checked={choice === value}
        onChange={() => grams === undefined ? setChoice('manual') : void save(grams, value)} /><span>{label}</span></label>)}</div>
    {choice === 'manual' && <div className="ks-admin-stock-manual">
      <label>Amount left <input name="stock-amount" inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)} /></label>
      <select name="stock-unit" aria-label="Unit" value={unit} onChange={event => setUnit(event.target.value as 'kg' | 'g')}><option value="kg">kg</option><option value="g">g</option></select>
      <button type="button" className="ks-admin-button" onClick={saveManual}>Save amount</button>
    </div>}
    <p role="status" className="ks-field-hint">{`Now: ${nowText(left)}`}</p>
    {error && <p role="alert">{error}</p>}
  </fieldset>
}
