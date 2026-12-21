import './StockLeft.css'
import { stockLeftLabel } from '../data/stockLeft'

/** "Only 1 kg left" under a sweet, while its stock is limited. */
export function StockLeft({ product }: { product: { stockLeftGrams?: number | null } }) {
  const text = stockLeftLabel(product.stockLeftGrams)
  return text ? <p className="ks-stock-left">{text}</p> : null
}
