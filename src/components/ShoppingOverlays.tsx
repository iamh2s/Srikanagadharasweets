import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, Minus, Plus, ShoppingBag, X } from 'lucide-react'
import { storeContactEmail, storeEmailLink } from '../data/storeContact'
import { Link } from 'react-router-dom'
import { isSoldOut, productSlug, soldOutLabel } from '../data/catalogClient'
import { overStock, stockFullText, stockLineText } from '../data/bagStock'
import { stockLeftLabel } from '../data/stockLeft'
import './StockLeft.css'
import { formatOfferPrice } from '../data/specialOfferClient'
import { formatPrice } from '../data/storefront'
import { giftsOn, keptCode } from '../data/giftCode'
import { GiftLine } from './GiftLine'
import type { Product, Weight } from '../pages/ModulePages'
import './ShoppingOverlays.css'

// The checkout page's own build setting, read here so the payment code stays out of the main script.
const onlinePayment = import.meta.env.VITE_POSTGRES_CHECKOUT === '1'

export type CartLine = {
  product: Product
  weight: Weight
  quantity: number
}

/** What a screen reader hears after a quantity button (WCAG 4.1.3): the line's new quantity and the subtotal. */
export function cartStatusText(cart: CartLine[], changed: { id: number; weight: Weight; name: string } | null, cartTotal: number) {
  if (!changed) return ''
  const line = cart.find(item => item.product.id === changed.id && item.weight === changed.weight)
  const full = line && overStock(cart, line.product, line.weight) ? ` ${stockFullText(cart, line.product)}` : ''
  return (line ? `${changed.name}, quantity ${line.quantity}.` : `${changed.name} removed.`) + ` Subtotal ${formatPrice(cartTotal)}.` + full
}

type CartDrawerProps = {
  cart: CartLine[]
  cartCount: number
  cartTotal: number
  onClose: () => void
  onUpdateQuantity: (productId: number, weight: Weight, change: number) => void
  onBrowse: () => void
}

function ShoppingDialog({ className, titleId, onClose, children }: {
  className: string
  titleId: string
  onClose: () => void
  children: ReactNode
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return

    dialog.showModal()
    return () => dialog.close()
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className={`shopping-dialog ${className}`}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      {children}
    </dialog>
  )
}

export function CartDrawer({
  standalone = false,
  cart,
  cartCount,
  cartTotal,
  onClose,
  onUpdateQuantity,
  onBrowse,
}: CartDrawerProps & { standalone?: boolean }) {
  const [changed, setChanged] = useState<{ id: number; weight: Weight; name: string } | null>(null)
  const change = (line: CartLine, delta: number) => {
    setChanged({ id: line.product.id, weight: line.weight, name: line.product.name })
    onUpdateQuantity(line.product.id, line.weight, delta)
  }
  const orderItems = cart.map(({ product, weight, quantity }) =>
    `${quantity} × ${product.name} (${product.id < 0 ? 'Offer' : weight}) — ${formatPrice(product.prices[weight] * quantity)}`,
  )
  const orderBody = [
    'Hello, I’d like to check availability for these items:',
    '',
    ...orderItems,
    '',
    `Estimated subtotal: ${formatOfferPrice(Math.round(cartTotal * 100))}`,
    'Please confirm availability, pricing, and delivery options.',
  ].join('\r\n')
  // The /cart page needs its own h1; the drawer dialog sits under the current page's h1.
  const Title = standalone ? 'h1' : 'h2'
  const Note = standalone ? 'h2' : 'h3'

  const bag = (
      <section className={standalone ? "cart-drawer cart-page" : "cart-drawer"}>
        <div className="drawer-heading">
          <div>
            <p className="eyebrow"><span /> Your little collection</p>
            <Title id="cart-title">Your bag <span>({cartCount})</span></Title>
          </div>
          {standalone ? <Link className="text-link" to="/shop-all#catalog">Shop all</Link> : <button className="icon-button" aria-label="Close cart" autoFocus onClick={onClose}><X size={20} /></button>}
        </div>
        {/* Always rendered, so the live region exists before the first change is announced. */}
        <p className="sr-only" role="status">{cartStatusText(cart, changed, cartTotal)}</p>
        {cart.length === 0 ? (
          <div className="empty-cart">
            <ShoppingBag size={34} />
            <Note>Your bag is taking a little break.</Note>
            <p>Fill it with something lovely to share.</p>
            <button className="button button-primary" onClick={onBrowse}>
              Find a favourite <ArrowRight size={15} />
            </button>
          </div>
        ) : (
          <>
            {standalone && <h2 className="sr-only">Items in your bag</h2>}
            <div className="cart-items">
              {cart.map((line) => (
                <article className="cart-line" key={`${line.product.id}-${line.weight}`}>
                  <img src={line.product.image} alt="" />
                  <div className="cart-line-copy">
                    <strong>{line.product.name}</strong>
                    {isSoldOut(line.product, line.weight) && <span>{soldOutLabel(line.product, line.weight)}</span>}
                    <span>{line.weight} · {formatPrice(line.product.prices[line.weight])}</span>
                    {/* A span, not StockLeft's paragraph: in the bag this is a small hint under the price. */}
                    {!isSoldOut(line.product, line.weight) && overStock(cart, line.product, line.weight)
                      ? <span className="ks-stock-left">{stockLineText(cart, line.product)}</span>
                      : stockLeftLabel(line.product.stockLeftGrams) && <span className="ks-stock-left">{stockLeftLabel(line.product.stockLeftGrams)}</span>}
                    <div className="quantity-control">
                      <button
                        aria-label={`Remove one ${line.product.name}`}
                        onClick={() => change(line, -1)}
                      >
                        <Minus size={13} />
                      </button>
                      <span>{line.quantity}</span>
                      <button
                        aria-label={`Add one ${line.product.name}`}
                        disabled={isSoldOut(line.product, line.weight)}
                        aria-disabled={overStock(cart, line.product, line.weight) || undefined}
                        onClick={() => { if (!overStock(cart, line.product, line.weight)) change(line, 1) }}
                      >
                        <Plus size={13} />
                      </button>
                    </div>
                  </div>
                  <strong className="cart-line-total">
                    {formatOfferPrice(Math.round(line.product.prices[line.weight] * line.quantity * 100))}
                  </strong>
                </article>
              ))}
            </div>
            <div className="cart-summary">
              <div><span>Subtotal</span><strong>{formatPrice(cartTotal)}</strong></div>
              {giftsOn && <GiftLine code={keptCode()} />}
              <Link className="button button-primary checkout-button" to="/checkout" onClick={standalone ? undefined : onClose}>Review checkout <ArrowRight size={15} /></Link>
              {!standalone && <Link className="text-link" to="/cart" onClick={onClose}>View bag</Link>}
              {!onlinePayment && (storeContactEmail ? (
                <>
                  <p>The shop will confirm availability, pricing, and delivery.</p>
                  <a
                    className="button button-primary checkout-button"
                    href={storeEmailLink('Order inquiry — Sri Kanagadhara Sweets', orderBody)}
                  >
                    Email your order inquiry <ArrowRight size={15} />
                  </a>
                </>
              ) : (
                <p className="checkout-notice">Online payment opens here soon. Your bag stays saved. To order today, call us or send us a message.</p>
              ))}
              <button className="continue-shopping" onClick={onClose}>Continue browsing</button>
            </div>
          </>
        )}
      </section>
  )
  if (standalone) return bag
  return <ShoppingDialog className="drawer-backdrop" titleId="cart-title" onClose={onClose}>{bag}</ShoppingDialog>
}

type ProductQuickViewProps = {
  product: Product
  weight: Weight
  onClose: () => void
  onWeightChange: (weight: Weight) => void
  onAddToCart: () => void
}

function ProductQuickView({
  product,
  weight,
  onClose,
  onWeightChange,
  onAddToCart,
}: ProductQuickViewProps) {
  return (
    <ShoppingDialog className="modal-backdrop" titleId="modal-product-name" onClose={onClose}>
      <section className="product-modal">
        <button className="modal-close icon-button" aria-label="Close product details" autoFocus onClick={onClose}>
          <X size={19} />
        </button>
        <img src={product.image} alt={product.name} />
        <div className="modal-product-copy">
          <span className="product-category">{product.category}</span>
          <h2 id="modal-product-name">{product.name}</h2>
          <p>{product.description}</p>
          <Link className="text-link" to={`/products/${productSlug(product)}`} onClick={onClose}>View full product details</Link>
          <p className="modal-weight-label">Choose your size</p>
          <div className="modal-weights">
            {(['250g', '500g', '1kg'] as const).map((option) => (
              <button
                className={weight === option ? 'selected' : ''}
                aria-pressed={weight === option}
                key={option}
                onClick={() => onWeightChange(option)}
              >
                {option}<span>{formatPrice(product.prices[option])}</span>
              </button>
            ))}
          </div>
          <button className="button button-primary modal-add" onClick={onAddToCart} disabled={isSoldOut(product, weight)}>
            {isSoldOut(product, weight) ? soldOutLabel(product, weight) : `Add to bag · ${formatPrice(product.prices[weight])}`}
            <ShoppingBag size={16} />
          </button>
        </div>
      </section>
    </ShoppingDialog>
  )
}

type ShoppingOverlaysProps = CartDrawerProps & {
  cartOpen: boolean
  activeProduct: Product | null
  weights: Record<number, Weight>
  onCloseProduct: () => void
  onWeightChange: (productId: number, weight: Weight) => void
  onAddToCart: (product: Product, weight: Weight) => void
}

export function ShoppingOverlays({
  cartOpen,
  activeProduct,
  weights,
  onCloseProduct,
  onWeightChange,
  onAddToCart,
  ...cartProps
}: ShoppingOverlaysProps) {
  return (
    <>
      {cartOpen && <CartDrawer {...cartProps} />}
      {activeProduct && (
        <ProductQuickView
          product={activeProduct}
          weight={weights[activeProduct.id] ?? '250g'}
          onClose={onCloseProduct}
          onWeightChange={(weight) => onWeightChange(activeProduct.id, weight)}
          onAddToCart={() => onAddToCart(activeProduct, weights[activeProduct.id] ?? '250g')}
        />
      )}
    </>
  )
}
