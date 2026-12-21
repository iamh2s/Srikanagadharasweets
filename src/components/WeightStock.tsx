import { useState } from 'react'
import type { Product, Weight } from '../pages/ModulePages'

const weights: Weight[] = ['250g', '500g', '1kg']

/** One strict PATCH; a tick is saved the moment it is made. */
export async function saveOutOfStock(variantId: number, outOfStock: boolean, csrfToken: string) {
  const response = await fetch(`/api/v1/admin/variants/${variantId}/out-of-stock`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ outOfStock }),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || body?.data?.outOfStock !== outOfStock) throw new Error(body?.error?.message ?? 'Stock could not be saved.')
}

/** A tick for each weight: ticked means out of stock. Nothing shows when the product has no variant ids (the bundled catalog). */
export function WeightStock({ product, csrfToken }: { product: Product; csrfToken: string }) {
  const [out, setOut] = useState<Weight[]>(product.soldOut ?? [])
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const ids = product.variantIds
  if (!ids) return null
  async function change(weight: Weight, checked: boolean) {
    setPending(true); setError(''); setMessage('')
    try {
      await saveOutOfStock(ids![weight]!, checked, csrfToken)
      setOut(current => checked ? [...current, weight] : current.filter(item => item !== weight))
      setMessage(`${weight} ${checked ? 'is out of stock' : 'is back in stock'}.`)
    } catch (err) { setError(err instanceof Error ? err.message : 'Stock could not be saved.') }
    finally { setPending(false) }
  }
  return <fieldset className="ks-admin-stock" disabled={pending}>
    <legend>Out of stock</legend>
    {weights.map(weight => <label key={weight} className="ks-admin-checkbox">
      <input type="checkbox" name={'out-of-stock-' + weight} checked={out.includes(weight)} disabled={!ids[weight]}
        onChange={event => void change(weight, event.target.checked)} /> {weight}</label>)}
    <p role="status" className="ks-field-hint">{message}</p>
    {error && <p role="alert">{error}</p>}
  </fieldset>
}
