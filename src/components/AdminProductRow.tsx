import { useState } from 'react'
import { Pencil } from 'lucide-react'
import { formatPrice } from '../data/storefront'
import type { Product } from '../pages/ModulePages'
import { ProductStock, StockPill } from './ProductStock'
import './AdminProductRow.css'

/** One product on the admin list as a card (after 21st.dev's Inventory Table): picture, category and tag, name, price, one status pill and Edit. */
export function AdminProductRow({ product, categoryName, canSetStock, archived, csrfToken, edit, restore }: {
  product: Product; categoryName: string; canSetStock: boolean; archived: boolean; csrfToken: string; edit: () => void; restore: () => void
}) {
  // One truth: the pill follows the stock control (what was just saved), else the product's own amount, else its in-stock flag.
  const [saved, setSaved] = useState<number | null | undefined>(undefined)
  const left = saved !== undefined ? saved : product.stockLeftGrams !== undefined ? product.stockLeftGrams : product.inStock === false ? 0 : null
  const price = product.prices['250g']
  return <article className="ks-admin-row ks-product-card">
    {product.image ? <img className="ks-product-photo" src={product.image} alt="" width={72} height={72} loading="lazy" decoding="async" />
      : <span className="ks-product-photo ks-product-photo-empty" aria-hidden="true">{product.name.slice(0, 1)}</span>}
    <div className="ks-product-info">
      <p className="ks-product-meta"><small>{categoryName}</small>{product.bestSeller && <span className="ks-product-tag">Bestseller</span>}</p>
      <h3>{product.name}</h3>
      <p className="ks-product-price">250g · {Number.isFinite(price) ? formatPrice(price) : 'Price missing'}</p>
      <StockPill left={left} />
    </div>
    <div className="ks-product-actions">
      {archived ? <button className="ks-admin-edit" onClick={restore}>Restore</button>
        : <button className="ks-admin-edit" onClick={edit} aria-label={`Edit ${product.name}`}><Pencil size={14} /> Edit</button>}
    </div>
    {canSetStock && !archived && <div className="ks-product-stock"><ProductStock product={product} csrfToken={csrfToken} saved={setSaved} /></div>}
  </article>
}
