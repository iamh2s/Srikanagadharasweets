import { useId, useState, type CSSProperties } from 'react'
import { Check, Minus, Plus } from 'lucide-react'
import { gramsText, manualGrams, stockLeftLabel } from '../data/stockLeft'
import type { Product } from '../pages/ModulePages'
import './ProductStock.css'

type Choice = 'always' | 'one' | 'five' | 'manual' | 'out'
type Tone = 'ok' | 'low' | 'out'
const chips: { choice: Choice; label: string; grams?: number | null }[] = [
  { choice: 'always', label: 'Always available', grams: null }, { choice: 'one', label: 'Only 1 kg left', grams: 1000 },
  { choice: 'five', label: 'Only 5 kg left', grams: 5000 }, { choice: 'manual', label: 'Manual' }, { choice: 'out', label: 'Out of stock', grams: 0 },
]
const choiceOf = (grams: number | null): Choice => grams === null ? 'always' : grams === 1000 ? 'one' : grams === 5000 ? 'five' : grams === 0 ? 'out' : 'manual'
const nowText = (grams: number | null) => grams === null ? 'always available' : grams === 0 ? 'out of stock' : gramsText(grams) + ' left'
// Green: always there. Gold: a limited amount (1 kg, 5 kg, or the shop's own number). Red: gone.
const toneOf = (choice: Choice): Tone => choice === 'always' ? 'ok' : choice === 'out' ? 'out' : 'low'

/** The one status of a sweet, from how much is left: the words and the colour the card and the track share. */
export const stockStatus = (grams: number | null) => ({
  tone: toneOf(choiceOf(grams)),
  words: grams === null ? 'Always available' : grams === 0 ? 'Out of stock' : stockLeftLabel(grams) ?? 'Out of stock',
})

/** A coloured dot and the words; the colour is never the only signal. */
export function StockPill({ left }: { left: number | null }) {
  const { tone, words } = stockStatus(left)
  return <span className="ks-stock-pill" data-tone={tone}><i aria-hidden="true" />{words}</span>
}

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
export function ProductStock({ product, csrfToken, saved: tell }: { product: Pick<Product, 'id' | 'stockLeftGrams'>; csrfToken: string; saved?: (grams: number | null) => void }) {
  const amountId = useId()
  const hintId = useId()
  const [left, setLeft] = useState<number | null>(product.stockLeftGrams ?? null)
  const [choice, setChoice] = useState<Choice>(choiceOf(left))
  const [amount, setAmount] = useState(left && choiceOf(left) === 'manual' ? String(Number((left / 1000).toFixed(3))) : '')
  const [unit, setUnit] = useState<'kg' | 'g'>('kg')
  const [pending, setPending] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')
  async function save(grams: number | null, next: Choice) {
    if (pending) return
    setPending(true); setError(''); setDone(false)
    try { const kept = await saveStockLeft(product.id, grams, csrfToken); setLeft(kept); setChoice(next); setDone(true); tell?.(kept) }
    catch (err) { setError(err instanceof Error ? err.message : 'Stock could not be saved.') }
    finally { setPending(false) }
  }
  const saveManual = () => {
    const grams = manualGrams(amount, unit)
    if (grams === null) return setError('Enter an amount above 0.')
    void save(grams, choiceOf(grams))
  }
  // The minus and plus buttons move the typed amount by half a kilo (or 50 g), never below 0.1 kg (10 g).
  const nudge = (direction: 1 | -1) => {
    const step = unit === 'kg' ? 0.5 : 50
    const next = Math.max(unit === 'kg' ? 0.1 : 10, (Number(amount) || 0) + direction * step)
    setAmount(String(unit === 'kg' ? Number(next.toFixed(3)) : Math.round(next))); setDone(false); setError('')
  }
  return <fieldset className="ks-admin-stock" aria-busy={pending || undefined} aria-describedby={hintId}>
    <legend>Stock</legend>
    <p id={hintId} className="ks-field-hint">Customers see this. Choose it only when it is true.</p>
    <div className="ks-admin-chips" data-tone={toneOf(choice)} style={{ '--i': chips.findIndex(chip => chip.choice === choice) } as CSSProperties}>
      <span className="ks-stock-thumb" aria-hidden="true" />
      {chips.map(({ choice: value, label, grams }) =>
        <label key={value} className="ks-admin-chip" data-tone={toneOf(value)}><input type="radio" name={'stock-' + product.id} value={value} checked={choice === value}
          onChange={() => { if (pending) return; setDone(false); if (grams === undefined) setChoice('manual'); else void save(grams, value) }} />
          <span>{choice === value && <Check size={14} strokeWidth={3} aria-hidden="true" />}{label}</span></label>)}
    </div>
    {choice === 'manual' && <div className="ks-stock-manual">
      <div className="ks-stock-amount">
        <label htmlFor={amountId}>Amount left</label>
        <div className="ks-stock-stepper">
          <button type="button" aria-label="Decrease amount" onClick={() => nudge(-1)}><Minus size={16} aria-hidden="true" /></button>
          <input id={amountId} name="stock-amount" inputMode="decimal" value={amount} onChange={event => { setAmount(event.target.value); setDone(false) }} />
          <button type="button" aria-label="Increase amount" onClick={() => nudge(1)}><Plus size={16} aria-hidden="true" /></button>
        </div>
      </div>
      <select name="stock-unit" aria-label="Unit" value={unit} onChange={event => setUnit(event.target.value as 'kg' | 'g')}><option value="kg">kg</option><option value="g">g</option></select>
      <button type="button" className="ks-admin-primary ks-stock-save" aria-disabled={pending || undefined} onClick={saveManual}>Save amount</button>
    </div>}
    {error && <p role="alert" className="ks-stock-error">{error}</p>}
    <p role="status" className="ks-field-hint ks-stock-now">{`Now: ${nowText(left)}`}{done && <strong className="ks-stock-saved"><Check size={14} strokeWidth={3} aria-hidden="true" /> Saved</strong>}</p>
  </fieldset>
}
