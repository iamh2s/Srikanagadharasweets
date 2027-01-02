import { lazy, Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowRight, Gift, Heart, MapPin, Package, Search } from 'lucide-react'
import type { CartLine } from '../components/ShoppingOverlays'
import { formatPrice } from '../data/storefront'
import { MissingSweets, Shop, unavailableLines } from '../components/MissingSweets'
import type { Product, Weight } from './ModulePages'
import { COURIER_NOTE, paidToCourier } from '../data/courier'
import { formatOfferPrice } from '../data/specialOfferClient'
import TestPayment, { readCheckout } from './TestPayment'
import { firebaseSignInEnabled } from '../data/firebaseConfig'
import { DeliveryClosed, PostgresCheckoutPayment, postgresCheckoutEnabled, authWrite, type OrderInput } from './PostgresCheckoutPayment'
import { arrivalWindow, deliveryDate } from '../data/deliveryText'
import { storePhone, storePhoneHref } from '../data/storeContact'
import { LocationFields } from '../components/LocationFields'
import { PhoneField } from '../components/PhoneField'
import { BuyerNumberCheck, CHECK_FIRST } from '../components/BuyerNumberCheck'
import { WhatsAppOptIn } from '../components/WhatsAppOptIn'
import { Field, RequiredNote } from '../components/Field'
import { AddressBlock, SaveAs, composeStreet, isAddressLabel, streetTooLong, type AddressLabel } from '../components/CheckoutAddress'
import StoreLoading from '../components/StoreLoading'
import { reportFieldError, validFormEmail } from '../data/formValidation'
import { checkoutIsOpen, oldOrderPageTarget, orderLabel } from '../data/orderStage'
import { ConfirmationMailLine, OrderLanding, orderNumber } from './OrderLanding'
import { OrderCancelInfo } from './OrderCancelInfo'
import type { OrderMoney } from '../../shared/orderStages'
import { profileSaveMessage } from '../data/serverMessage'
import { COUPON_REFUSALS, CouponBox, couponCode, couponProblem, intentKey } from './CouponCheckout'
import { GiftLine } from '../components/GiftLine'
import { forgetCode, keptCode } from '../data/giftCode'
import { ChoiceLine, hasOffer, isOfferSku, offerQuantityProblem, orderSku } from './OfferCheckout'
import { QuoteCheckout, QuoteOrderStatus, QuotePlaced, QUOTE_WHATSAPP_LABEL, type PlacedQuote, type QuoteFields } from './QuoteOrders'
import './CustomerCommerce.css'

const FirebaseAccount = lazy(() => import('./FirebaseAccount'))
type Props = {
  page: string; cart: CartLine[]; cartTotal: number; products: Product[]
  addToCart: (product: Product, weight: Weight) => unknown; updateQuantity: (productId: number, weight: Weight, change: number) => void
}
// Local delivery has timed slots (startsAt, endsAt); every other zone has one dispatch slot with its expected window.
type DeliverySlot = { id: string; startsAt?: string; endsAt?: string; expectedFrom?: string; expectedTo?: string }
export type DeliveryOptions = { date: string; chargePaise: number | null; slots: DeliverySlot[]; mode?: 'FIXED' | 'QUOTE' | 'CLOSED' }
type Address = { name: string; street: string; city: string; state: string; pin: string }
type OrderItem = { name: string; weight: string; quantity: number; total: number }
type Order = { ref: string; date: string; items: OrderItem[]; subtotal: number; gift: boolean }
const ordersKey = 'kanagadhara.demo.orders.v1'
const demoAddressesEnabled = import.meta.env.DEV && ['localhost', '127.0.0.1'].includes(window.location.hostname)
const addressesKey = 'kanagadhara.demo.addresses.v1'
const blankAddress: Address = { name: '', street: '', city: '', state: '', pin: '' }
const addressFields: { key: keyof Address; label: string; limit: number }[] = [
  { key: 'name', label: 'Recipient name', limit: 120 }, { key: 'street', label: 'Street address', limit: 180 },
  { key: 'city', label: 'Town or city', limit: 80 }, { key: 'state', label: 'State or union territory', limit: 80 },
  { key: 'pin', label: 'PIN code', limit: 6 },
]

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
function isAddress(value: unknown): value is Address {
  return record(value) && addressFields.every(({ key, limit }) => {
    const field = value[key]
    return typeof field === 'string' && field.trim().length > 0 && field.length <= limit
  }) && /^[1-9]\d{5}$/.test(String(value.pin))
}
function isOrder(value: unknown): value is Order {
  return record(value) && typeof value.ref === 'string' && /^KS-[A-F0-9]{16}$/.test(value.ref)
    && typeof value.date === 'string' && Number.isFinite(Date.parse(value.date))
    && typeof value.subtotal === 'number' && Number.isFinite(value.subtotal) && value.subtotal >= 0
    && typeof value.gift === 'boolean' && Array.isArray(value.items) && value.items.length > 0
    && value.items.every(item => record(item) && typeof item.name === 'string' && typeof item.weight === 'string'
      && typeof item.quantity === 'number' && Number.isSafeInteger(item.quantity) && item.quantity > 0
      && typeof item.total === 'number' && Number.isFinite(item.total) && item.total >= 0)
}
function saved<T>(key: string, valid: (item: unknown) => item is T): T[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value.filter(valid) : []
  } catch { return [] }
}
function persist(key: string, value: unknown[]) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true }
  catch { return false }
}
function addressText(a: Address) {
  return [a.name, a.street, a.city, a.state, a.pin, 'India'].join(', ')
}
function AddressFields({ value, change }: { value: Address; change: (a: Address) => void }) {
  return <>{addressFields.slice(0, 2).map(({ key, label, limit }) =>
    <Field key={key} label={label}>
      <input required maxLength={limit} value={value[key]} autoComplete={key === 'street' ? 'street-address' : 'name'}
        pattern=".*\S.*" data-error={'Enter the ' + label.toLowerCase()}
        onChange={e => change({ ...value, [key]: e.target.value })} />
    </Field>)}
    <LocationFields checkout className="ks-form-pair" value={{ country: 'India', state: value.state, city: value.city, pincode: value.pin }}
      change={({ state, city, pincode }) => change({ ...value, state, city, pin: pincode })} />
  </>
}
// focus: the panel replaced the form the visitor just sent, so its heading takes focus.
function Panel({ title, children, focus = false }: { title: string; children: ReactNode; focus?: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { if (focus) heading.current?.focus() }, [focus])
  return <section className="cc-panel"><h2 ref={heading} tabIndex={focus ? -1 : undefined}>{title}</h2>{children}</section>
}
/** estimate: the amounts here are the browser's own. Once the order is reserved the server's amounts are shown by the review panel, and none are shown here. */
export function Items({ items, subtotal, estimate = true }: { items: OrderItem[]; subtotal: number; estimate?: boolean }) {
  return <><ul className="cc-items">{items.map((item, i) =>
    <li key={i}><span><strong>{item.name}</strong><small>{item.weight} · Qty {item.quantity}</small></span>
      {estimate && <b>{formatOfferPrice(Math.round(item.total * 100))}</b>}</li>)}</ul>
    {estimate && <><div className="cc-total"><span>Estimated item subtotal</span><strong>{formatOfferPrice(Math.round(subtotal * 100))}</strong></div>
      <p className="ks-field-hint">These prices are estimates. The shop’s server confirms every amount when you reserve your order.</p></>}</>
}
type CheckoutProfile = { details: Partial<Address & { contact: string; email: string; label: string }>; csrfToken: string; whatsappOrderMessages?: boolean }
// The order the PostgreSQL checkout reserves. The WhatsApp choice is always sent, false unless the customer ticked the box,
// and false for a gift (a gift message, even an empty one), which goes to someone else's number.
export const orderInput = (customer: Omit<OrderInput['address'], 'pincode'>, pincode: string, delivery: { date: string; slotId: string },
  cart: Bag['cart'], whatsappOptIn: boolean, couponCode = ''): OrderInput => ({
  address: { ...customer, pincode }, date: delivery.date, slotId: delivery.slotId,
  items: cart.map(({ product, weight, quantity }) => ({ sku: orderSku(product, weight), quantity })),
  whatsappOptIn: whatsappOptIn && customer.giftMessage === undefined,
  // Only the code, in capitals; the server reads its percent and computes every amount (R17).
  ...(couponCode.trim() ? { couponCode: couponCode.trim().toUpperCase() } : {}),
})
// The WhatsApp box is shared with the Contact and help forms: src/components/WhatsAppOptIn.tsx.
export { WhatsAppOptIn }
type Bag = Pick<Props, 'cart' | 'cartTotal'>

// Checkout shows only when this build has the Postgres checkout flag AND the server says it is open; otherwise the unavailable page.
function CheckoutGate({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<boolean | null>(postgresCheckoutEnabled ? null : false)
  useEffect(() => {
    if (!postgresCheckoutEnabled) return
    const controller = new AbortController()
    fetch('/api/v1/checkout/status', { cache: 'no-store', signal: controller.signal }).then(response => response.ok ? response.json() : null)
      .then(body => setOpen(checkoutIsOpen(body))).catch(() => { if (!controller.signal.aborted) setOpen(false) })
    return () => controller.abort()
  }, [])
  if (open === null) return <StoreLoading inline />
  return open ? <>{children}</> : <CheckoutUnavailable />
}

export function CheckoutUnavailable() {
  return <Panel title="Order by phone for now">
    <p>Online payment opens here soon. Your bag stays saved. To order today, call us or send us a message.</p>
    <div className="cc-stack cc-closed">
      <a className="button button-primary" href={storePhoneHref}>Call {storePhone}</a>
      <Link className="button button-outline" to="/contact">Send a message</Link>
      <Link className="cc-link" to="/cart">Return to your bag</Link>
    </div>
  </Panel>
}

function Checkout(bag: Bag) {
  const [profile, setProfile] = useState<CheckoutProfile | null>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [placed, setPlaced] = useState<PlacedQuote | null>(null)
  useEffect(() => {
    let request: AbortController
    async function refresh() {
      request?.abort()
      const controller = new AbortController()
      request = controller
      try {
        const options = { cache: 'no-store' as const, signal: controller.signal }
        const session = await readCheckout<{ role: string } | null>('/auth/me', options)
        if (session?.role !== 'customer') {
          if (!controller.signal.aborted) { setProfile(null); setFailed(false) }
          return
        }
        const response = await fetch('/api/v1/auth/checkout-profile', options)
        if (!response.ok && response.status !== 401) throw new Error()
        const next = response.ok ? (await response.json()).data as CheckoutProfile : null
        if (!controller.signal.aborted) { setProfile(next); setFailed(false) }
      } catch {
        if (!controller.signal.aborted) { setProfile(undefined); setFailed(true) }
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('sks-refresh-checkout', refresh)
    return () => {
      request?.abort()
      window.removeEventListener('focus', refresh)
      window.removeEventListener('sks-refresh-checkout', refresh)
    }
  }, [retry])
  const missing = unavailableLines(bag.cart)
  // The form and the empty or out-of-stock panels replace each other, buttons and all: focus goes to the page's content, not nowhere.
  const blocked = !bag.cart.length || missing.length > 0
  const wasBlocked = useRef(blocked)
  useEffect(() => {
    if (wasBlocked.current !== blocked && document.activeElement === document.body) document.getElementById('main-content')?.focus()
    wasBlocked.current = blocked
  }, [blocked])
  // A quote order empties the bag: its confirmation stays on screen.
  if (placed) return <QuotePlaced order={placed} />
  if (!bag.cart.length) return <Panel title="Your bag is empty"><Link className="cc-link" to="/shop-all#catalog">Browse the shop</Link>
    <MissingSweets problem={null} /></Panel>
  if (missing.length) return <Panel title="Some items are out of stock">
    <p>Remove out-of-stock items from your bag to continue.</p>
    <MissingSweets problem={{ items: missing }} />
  </Panel>
  if (failed) return <Panel title="Checkout is unavailable"><p>We couldn’t load your account details.</p>
    <button type="button" className="cc-link" onClick={() => setRetry(value => value + 1)}>Try again</button></Panel>
  if (profile === undefined) return <Panel title="Checkout"><p role="status">Checking your account…</p></Panel>
  if (!profile) return <Panel title="Sign in before payment"><p>Sign in with a customer account to continue. Your bag will be here when you return.</p>
    <Link className="button button-primary" to="/account?next=checkout">Sign in to check out</Link></Panel>
  return <CustomerCheckout key={profile.csrfToken} {...bag} profile={profile} placed={order => {
    setPlaced(order)
    window.dispatchEvent(new Event('sks-order-placed'))
  }} />
}

// What was typed at checkout, kept while the page stays open, so emptying or changing the bag doesn't lose it. Memory only,
// never browser storage, and tied to the session's token so another account never sees it. The coupon, the delivery slot and
// the WhatsApp tick are not kept: consent is given again.
type Typed = { csrfToken: string; address: Address; area: string; label: AddressLabel | ''; contact: string; email: string; gift: boolean; message: string; receiver: string }
let typed: Typed | null = null
export const keepTyped = (next: Typed) => { typed = next }
export const forgetTyped = () => { typed = null }
// Signing out drops it too (the token check above already keeps it from another account).
if (typeof window !== 'undefined') window.addEventListener?.('sks-session-ended', forgetTyped)

export function CustomerCheckout({ cart, cartTotal, profile, placed }: Bag & { profile: CheckoutProfile; placed?: (order: PlacedQuote) => void }) {
  const kept = typed?.csrfToken === profile.csrfToken ? typed : null
  const [address, setAddress] = useState<Address>(kept?.address ?? { ...blankAddress, ...profile.details })
  const [area, setArea] = useState(kept?.area ?? '')
  const [label, setLabel] = useState<AddressLabel | ''>(kept?.label ?? (isAddressLabel(profile.details.label) ? profile.details.label : ''))
  const [contact, setContact] = useState(kept?.contact ?? (profile.details.contact || ''))
  const [email, setEmail] = useState(kept?.email ?? (profile.details.email || ''))
  const [remember, setRemember] = useState(false)
  // Only orders reserved by the PostgreSQL checkout can send the WhatsApp confirmation, and only while the server offers it.
  const offerWhatsApp = postgresCheckoutEnabled && profile.whatsappOrderMessages === true
  const [whatsApp, setWhatsApp] = useState(false)
  const [gift, setGift] = useState(kept?.gift ?? false)
  // The WhatsApp number a code was checked for; it stops counting when the phone changes.
  const [verifiedPhone, setVerifiedPhone] = useState('')
  // A number the order refused: its ✓ goes and it is not looked up again, so the code button shows.
  const [refusedPhone, setRefusedPhone] = useState('')
  const waVerified = verifiedPhone !== '' && verifiedPhone === contact
  // While WhatsApp is on, only a buyer with a checked number can order, gift or not. askedPhone: the number the message is for.
  const [askedPhone, setAskedPhone] = useState<string | null>(null)
  const numberProblem = askedPhone === contact && !waVerified ? CHECK_FIRST : ''
  function askForNumber() {
    setAskedPhone(contact)
    requestAnimationFrame(() => document.getElementById('buyer-number-check')?.focus())
  }
  // The server no longer counts the number: back to the box, which offers a new code.
  function numberRefused() {
    setRefusedPhone(contact)
    setVerifiedPhone('')
    setDelivery(null)
    askForNumber()
  }
  // A gift's courier needs the receiver's own number; the number above stays the buyer's.
  const needsReceiver = offerWhatsApp && gift
  const [receiver, setReceiver] = useState(kept?.receiver ?? '')
  const [message, setMessage] = useState(kept?.message ?? '')
  useEffect(() => keepTyped({ csrfToken: profile.csrfToken, address, area, label, contact, email, gift, message, receiver }),
    [profile.csrfToken, address, area, label, contact, email, gift, message, receiver])
  const [delivery, setDelivery] = useState<DeliveryOptions | null>(null)
  const [closed, setClosed] = useState(false)
  const [slotId, setSlotId] = useState('')
  const [reserved, setReserved] = useState(false)
  // Filled in from a shared link (?code=); any other typed code is not kept.
  const [coupon, setCoupon] = useState(() => postgresCheckoutEnabled ? keptCode() : '')
  const [couponError, setCouponError] = useState('')
  const couponIssue = couponProblem(coupon)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [detailsSaved, setDetailsSaved] = useState(false)
  const errorLine = useRef<HTMLParagraphElement>(null)
  // One Idempotency-Key per quote order, reused if the first answer is lost.
  const quoteKey = useRef<{ text: string; key: string } | null>(null)
  // The button was disabled while checking; the message takes focus once it is on the page, so it is read.
  // review() clears the error first, so the same message again still moves focus.
  useEffect(() => { if (error) errorLine.current?.focus() }, [error])
  const items = cart.map(({ product, weight, quantity }) => ({ name: product.name, weight: product.id < 0 ? 'Offer' : weight, quantity, total: product.prices[weight] * quantity }))
  const customer = {
    recipient: address.name, contact: '+91' + contact, email: email.trim() || undefined,
    street: composeStreet(address.street, area), country: 'India' as const, city: address.city, state: address.state,
    giftMessage: gift ? message.trim() : undefined,
    receiverContact: needsReceiver ? '+91' + receiver : undefined,
  }

  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    if (streetTooLong(address.street, area)) return reportFieldError(event.currentTarget, 'street', 'The house number, building and area are too long. Please shorten them.')
    if (!validFormEmail(email.trim())) return reportFieldError(event.currentTarget, 'email', 'Enter an email address like name@example.com')
    const tooMany = offerQuantityProblem(cart)
    if (tooMany) { setClosed(false); return setError(tooMany) }
    if (offerWhatsApp && !waVerified) return askForNumber()
    setBusy(true)
    setError('')
    setClosed(false)
    setDetailsSaved(false)
    try {
      const result = await readCheckout<{ serviceable: boolean; earliestDate?: string | null; chargePaise?: number | null; mode?: DeliveryOptions['mode'] }>('/pincodes/' + encodeURIComponent(address.pin))
      if (!result.serviceable || !result.earliestDate) {
        setClosed(true)
        throw new Error('Delivery to this PIN code isn’t open yet.')
      }
      const params = new URLSearchParams({ pincode: address.pin, date: result.earliestDate })
      const options = await readCheckout<Omit<DeliveryOptions, 'chargePaise'>>('/delivery/slots?' + params)
      if (!options.slots.length) throw new Error('No delivery slots are available. Please try again later.')
      if (remember) {
        const { name, city, state, pin } = address
        const street = customer.street
        const response = await fetch('/api/v1/auth/checkout-profile', { method: 'PUT', headers: authWrite(profile.csrfToken),
          body: JSON.stringify({ name, street, city, state, pin, contact, email: email.trim(), ...(label && { label }) }) })
        if ([401, 403].includes(response.status)) window.dispatchEvent(new Event('sks-refresh-checkout'))
        if (!response.ok) throw new Error(profileSaveMessage(response.status, await response.json().catch(() => null)))
        setDetailsSaved(true)
      }
      setDelivery({ ...options, chargePaise: result.chargePaise ?? null, mode: result.mode })
      setSlotId(options.slots[0].id)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delivery could not be checked.')
    } finally {
      setBusy(false)
    }
  }

  // A "Shop confirms" zone: the order is placed without paying, and the shop sends the total (R16 §2, §9).
  async function placeQuote() {
    if (couponIssue) return setCouponError(couponIssue)
    const input = orderInput(customer, address.pin, { date: delivery!.date, slotId }, cart, offerWhatsApp && whatsApp, coupon)
    let order: PlacedQuote
    try {
      order = await readCheckout<PlacedQuote>('/orders', {
        method: 'POST', headers: authWrite(profile.csrfToken, { 'Idempotency-Key': intentKey(quoteKey, input) }), body: JSON.stringify(input),
      })
    } catch (err) {
      const { code } = err as { code?: string }
      if (code === 'WHATSAPP_NOT_VERIFIED') return numberRefused()
      if (!code || !COUPON_REFUSALS.includes(code)) throw err
      // A refused code placed nothing: it shows by the box (a new code gets a new key).
      return setCouponError(err instanceof Error ? err.message : 'This coupon code doesn’t work for this order.')
    }
    forgetTyped()
    forgetCode()
    placed?.(order)
  }
  const couponBox = postgresCheckoutEnabled && <><CouponBox value={coupon} error={couponError} locked={reserved} offerBox={hasOffer(cart)}
    change={value => { setCoupon(value); setCouponError('') }} />
    {!reserved && !couponError && <GiftLine code={couponCode(coupon) ?? ''} wait={600} />}</>
  const quote = postgresCheckoutEnabled && delivery?.mode === 'QUOTE'

  const count = items.reduce((sum, item) => sum + item.quantity, 0)

  // One compact column: the bag as a collapsible summary (count and total on the right), Offers & Rewards with the coupon box, then the steps.
  return <div className="cc-grid cc-compact">
    <details className="cc-panel cc-summary" open>
      <summary><span>Order summary</span><span>{count} {count === 1 ? 'item' : 'items'}{!reserved && <> · <b>{formatOfferPrice(Math.round(cartTotal * 100))}</b></>}</span></summary>
      <Items items={items} subtotal={cartTotal} estimate={!reserved} />
    </details>
    {couponBox && <Panel title="Offers &amp; Rewards">{couponBox}</Panel>}
    <div className="cc-stack">
    {delivery ? <Panel title={quote ? 'Review and place your order' : 'Review and pay'} focus>
      {detailsSaved && <p role="status">Contact and delivery details saved to your account.</p>}
      <h3>Delivery address</h3><p>{addressText({ ...address, street: customer.street })}</p><h3>{needsReceiver ? 'Your WhatsApp number' : 'Contact number'}</h3><p>+91 {contact}</p>
      {needsReceiver && <><h3>Receiver’s phone number</h3><p>+91 {receiver}</p></>}
      {customer.email && <><h3>Email</h3><p>{customer.email}</p></>}
      {gift && <><h3>Gift message</h3><p>{message.trim() || 'Gift packaging requested'}</p></>}
      {!reserved && <button type="button" className="cc-link" onClick={() => setDelivery(null)}>Edit details</button>}
      {quote ? <QuoteCheckout offerBox={hasOffer(cart)} subtotalPaise={Math.round(cartTotal * 100)} email={Boolean(customer.email)} whatsApp={offerWhatsApp && whatsApp && !gift}
        whatsAppBox={<WhatsAppOptIn offered={offerWhatsApp} gift={gift} checked={whatsApp} change={setWhatsApp} label={QUOTE_WHATSAPP_LABEL} />}
        place={placeQuote} /> : <>
      <DeliveryChoice delivery={delivery} slotId={slotId} reserved={reserved} choose={setSlotId} />
      <ConfirmationMailLine />
      {postgresCheckoutEnabled ? <PostgresCheckoutPayment key={slotId} csrfToken={profile.csrfToken} reserve={setReserved} courier={paidToCourier(delivery.chargePaise)}
        whatsAppRefused={numberRefused}
        couponProblem={couponIssue} couponRefused={setCouponError} paying={forgetTyped}
        input={orderInput(customer, address.pin, { date: delivery.date, slotId }, cart, offerWhatsApp && whatsApp, coupon)} /> : <TestPayment key={slotId} csrfToken={profile.csrfToken} pincode={address.pin} cart={cart} date={delivery.date} slotId={slotId} customer={customer} />}
      </>}
    </Panel> : <form className="ks-form" onSubmit={review}><Panel title="Contact and delivery">
      <fieldset className="cc-checkout-fields" disabled={busy}>
      <RequiredNote />
      <fieldset>
        <legend>Delivery address</legend>
        <AddressBlock value={address} area={area} change={place => setAddress({ ...address, ...place })} changeArea={setArea} />
      </fieldset>
      <fieldset>
        <legend>Contact</legend>
        <PhoneField label={needsReceiver ? 'Your WhatsApp number' : 'Phone number'} name="contact" required value={contact} onChange={setContact} pickCountry={false} />
        {offerWhatsApp && <BuyerNumberCheck phone={contact} csrfToken={profile.csrfToken} verified={waVerified} onVerified={() => setVerifiedPhone(contact)}
          ask={refusedPhone !== contact} problem={numberProblem} onSent={() => setAskedPhone(null)} />}
        <WhatsAppOptIn offered={offerWhatsApp} gift={gift} checked={whatsApp} change={setWhatsApp} />
        <Field label="Full Name">
          <input name="name" autoComplete="name" required maxLength={120} pattern=".*\S.*" data-error="Enter your full name"
            value={address.name} onChange={e => setAddress({ ...address, name: e.target.value })} />
        </Field>
        <Field label="Email">
          <input name="email" type="email" autoComplete="email" maxLength={254} required value={email} placeholder="name@example.com" onChange={e => setEmail(e.target.value)} />
        </Field>
      </fieldset>
      <SaveAs value={label} change={setLabel} />
      <label className="cc-check"><input name="remember-checkout-details" type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />Save these details to my account for next time</label>
      <label className="cc-check"><input name="gift-order" type="checkbox" checked={gift} onChange={e => {
        setGift(e.target.checked)
        // A gift hides the WhatsApp box; if it comes back, the customer chooses again.
        if (e.target.checked) setWhatsApp(false)
      }} /><Gift size={17} aria-hidden="true" /> This is a gift</label>
      {needsReceiver && <PhoneField label="Receiver’s phone number" name="receiverContact" required value={receiver} onChange={setReceiver} pickCountry={false}
        note="Give us this number only with the receiver’s permission." />}
      {gift && <Field label="Gift message"><textarea name="gift-message" maxLength={240} value={message} onChange={e => setMessage(e.target.value)} /></Field>}
      <button className="button button-primary" type="submit" aria-busy={busy}>{busy ? 'Checking delivery…' : 'Review and pay'} <ArrowRight size={16} aria-hidden="true" /></button>
      </fieldset>
      {error && <p role="alert" ref={errorLine} tabIndex={-1}>{closed ? <DeliveryClosed /> : error}</p>}
    </Panel></form>}
  </div></div>
}
/** The server's delivery charge, then local's date and time slot, or the dispatch date and when the order should arrive. */
export function DeliveryChoice({ delivery, slotId, reserved, choose }: { delivery: DeliveryOptions; slotId: string; reserved: boolean; choose: (id: string) => void }) {
  const dispatch = delivery.slots.find(slot => slot.id === 'dispatch')
  return <>
    {paidToCourier(delivery.chargePaise) ? <p>{COURIER_NOTE}</p>
      : delivery.chargePaise !== null && <><h3>Delivery charge</h3><p>{formatOfferPrice(delivery.chargePaise)}</p></>}
    {dispatch?.expectedFrom && dispatch.expectedTo ? <>
      <h3>Delivery</h3>
      <p>Dispatched on {deliveryDate(delivery.date)}. Arrives {arrivalWindow(dispatch.expectedFrom, dispatch.expectedTo)}.</p>
    </> : <Field label={'Delivery slot on ' + deliveryDate(delivery.date)}>
      <select name="delivery-slot" value={slotId} disabled={reserved} onChange={event => choose(event.target.value)}>{delivery.slots.map(slot =>
        <option key={slot.id} value={slot.id}>{slot.startsAt?.slice(11, 16)}–{slot.endsAt?.slice(11, 16)} IST</option>
      )}</select>
    </Field>}
  </>
}
function AddressBook() {
  const [entries, setEntries] = useState(() => saved(addressesKey, isAddress))
  const [address, setAddress] = useState(blankAddress)
  const [notice, setNotice] = useState('')
  const noticeLine = useRef<HTMLParagraphElement>(null)
  function change(next: Address[], success: string) {
    if (!persist(addressesKey, next)) { setNotice('This browser could not update your address book.'); return false }
    setEntries(next); setNotice(success); return true
  }
  function add(event: FormEvent) {
    event.preventDefault()
    const existing = saved(addressesKey, isAddress)
    if (existing.some(a => addressText(a) === addressText(address))) { setNotice('This address is already saved.'); return }
    if (change([...existing, address], 'Demo address saved.')) {
      setAddress(blankAddress)
      requestAnimationFrame(() => noticeLine.current?.focus())
    }
  }
  return <><div className="cc-grid"><Panel title="Saved on this device">
    {entries.length ? <ul className="cc-list">{entries.map(a => <li key={addressText(a)}><strong>{a.name}</strong><p>{addressText(a)}</p>
      <button className="cc-link" onClick={() => change(saved(addressesKey, isAddress).filter(other => addressText(other) !== addressText(a)), 'Address removed.')}>Remove {a.name}</button></li>)}</ul> : <p>Your demo address book is empty.</p>}
  </Panel><Panel title="Add a demo address"><p>Use a fictional address. Saving it makes it visible to anyone using this browser.</p>
    <form className="ks-form" onSubmit={add}><RequiredNote />
      <AddressFields value={address} change={setAddress} /><button className="button button-primary" type="submit">Save demo address on this device</button></form>
  </Panel></div><p role="status" ref={noticeLine} tabIndex={-1}>{notice}</p></>
}
function OrderDetails() {
  const [params] = useSearchParams()
  const { pathname } = useLocation()
  const pathRef = /^\/(?:account\/orders\/([^/]+)|orders\/([^/]+)\/confirmation)\/?$/.exec(pathname)
  const ref = (pathRef?.[1] ?? pathRef?.[2] ?? params.get('ref'))?.trim().toUpperCase()
  const order = saved(ordersKey, isOrder).find(o => o.ref === ref)
  return order ? <Panel title="Demo order recorded"><p className="cc-reference">{order.ref}</p>
    <p>Saved on {new Date(order.date).toLocaleDateString('en-IN')}. Payment and dispatch are unavailable in demo checkout.</p>
    <Items items={order.items} subtotal={order.subtotal} />
    {order.gift && <p>Gift packaging requested</p>}
    {pathname.endsWith('/confirmation') && <p><Link className="cc-link" to={'/account/orders/' + order.ref}>View order details</Link></p>}
    <Link className="cc-link" to="/account/orders">View order history</Link></Panel> :
    <Panel title="Order unavailable"><p>Check the reference and try again, or contact the shop.</p><Link className="cc-link" to="/track-order">Look up an order</Link></Panel>
}
function History() {
  const orders = saved(ordersKey, isOrder)
  return <Panel title="Orders on this device">{orders.length ? <ul className="cc-list">{orders.map(order => <li key={order.ref}>
    <Link className="cc-link" to={'/account/orders/' + order.ref}>{order.ref}</Link><p>{new Date(order.date).toLocaleDateString('en-IN')} · {formatPrice(order.subtotal)} · Demo order</p>
  </li>)}</ul> : <><p>Your demo order history is empty.</p><Link className="cc-link" to="/shop-all#catalog">Browse the shop</Link></>}</Panel>
}
type AccountOrder = QuoteFields & {
  id: string; status: string; totalPaise: number; createdAt: string
  // The server's own stage (contract C); an older server has none and the status text shows as before.
  stage?: string; lastPayment?: 'failed' | null; afterClose?: boolean; heldUntil?: string
  subtotalPaise?: number; deliveryPaise?: number; dispatchDate?: string; deliverySlot?: string; money?: OrderMoney | null
  deliveryAddress?: { recipient?: string; contact?: string; email?: string; street?: string; city?: string; state?: string; pincode?: string }
  items: { sku: string; productName: string; weightGrams?: number | null; weightLabel?: string; quantity: number; lineTotalPaise: number }[]
}
const orderDate = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' })

/** The buyer cancels their own quote order (R16 §5): the CSRF token comes from the checkout profile. */
async function cancelQuoteOrder(id: string) {
  const profile = await fetch('/api/v1/auth/checkout-profile', { cache: 'no-store' }).then(response => response.ok ? response.json() : null).catch(() => null)
  if (!profile?.data?.csrfToken) throw new Error('Sign in again to cancel this order.')
  await readCheckout('/orders/' + encodeURIComponent(id) + '/cancel', { method: 'POST', headers: authWrite(profile.data.csrfToken), body: '{}' })
}

export function AccountOrderDetails({ order, changed }: { order: AccountOrder; changed?: () => void }) {
  const address = order.deliveryAddress
  // Before the shop's charge, a quote order's delivery is not ₹0: it isn't known yet.
  const chargeKnown = !order.quoteState || order.status === 'PAID' || order.status === 'PAYMENT_REVIEW'
  return <>
    <ul>{order.items.map(item => <li key={item.sku}>
      {item.productName} · {item.weightLabel ?? (isOfferSku(item.sku) ? 'Offer box' : item.weightGrams ? item.weightGrams + ' g' : 'Quantity')} × {item.quantity} · {formatPrice(item.lineTotalPaise / 100)}
    </li>)}</ul>
    {order.items.some(item => isOfferSku(item.sku)) && <ChoiceLine />}
    {order.subtotalPaise !== undefined && <p>Items subtotal {formatPrice(order.subtotalPaise / 100)}</p>}
    {order.coupon && <p>Coupon {order.coupon.code} ({order.coupon.percentOff}% off sweets) −{formatPrice((order.discountPaise ?? 0) / 100)}</p>}
    {order.quoteState && <QuoteOrderStatus order={order} cancel={async () => { await cancelQuoteOrder(order.id); changed?.() }} />}
    {!order.quoteState && order.dispatch && <QuoteOrderStatus order={order} cancel={async () => {}} />}
    <OrderCancelInfo order={order} />
    {/* A cancelled order has no charge to come and no day to send it. */}
    {!order.cancelledAt && order.deliveryPaise !== undefined && chargeKnown && (paidToCourier(order.deliveryPaise) ? order.stage !== 'sent' && order.stage !== 'delivered' && <p>{COURIER_NOTE}</p> : <p>Delivery charge {formatPrice(order.deliveryPaise / 100)}</p>)}
    {/* A courier order has no time slot: its dispatch date only, never the slot id "dispatch". */}
    {!order.cancelledAt && order.dispatchDate && <p>Dispatch date {order.deliverySlot === 'dispatch' ? deliveryDate(order.dispatchDate.slice(0, 10)) : orderDate.format(new Date(order.dispatchDate))}</p>}
    {!order.cancelledAt && order.deliverySlot && order.deliverySlot !== 'dispatch' && <p>Delivery slot {order.deliverySlot}</p>}
    {address && <section>
      <h3>Delivery details</h3>
      <p>{[address.recipient, address.street, address.city, address.state, address.pincode].filter(Boolean).join(', ')}</p>
      {address.contact && <p>{address.contact}</p>}
      {address.email && <p>{address.email}</p>}
    </section>}
  </>
}

function AccountOrders({ orderId }: { orderId?: string }) {
  const [orders, setOrders] = useState<AccountOrder[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState(0)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setFailure(0)
    const path = orderId ? '/' + encodeURIComponent(orderId) : cursor ? '?cursor=' + encodeURIComponent(cursor) : ''
    fetch('/api/v1/orders' + path, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) {
        if (!controller.signal.aborted) setFailure(response.status)
        return
      }
      const page = await response.json() as { data: AccountOrder | AccountOrder[]; nextCursor?: string | null }
      if (controller.signal.aborted) return
      const entries = Array.isArray(page.data) ? page.data : [page.data]
      setOrders(previous => cursor ? [...previous, ...entries] : entries)
      setNextCursor(page.nextCursor ?? null)
    }).catch(() => { if (!controller.signal.aborted) setFailure(503) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [cursor, orderId, retry])
  return <Panel title={orderId ? 'Order details' : 'Your orders'}>
    {failure === 401 && <Link className="cc-link" to="/account?next=orders">Sign in with Google to view your orders</Link>}
    {failure === 404 && <p role="status">{orderId ? 'This order is unavailable.' : 'Order history is unavailable.'}</p>}
    {failure !== 0 && failure !== 401 && failure !== 404 && <p role="alert">Could not load orders.{' '}
      <button className="cc-link" type="button" onClick={() => setRetry(value => value + 1)}>Try again</button>
    </p>}
    {loading && <p role="status">Loading orders…</p>}
    {!loading && !failure && !orders.length && <p>No orders are linked to this Google account yet.</p>}
    {failure !== 401 && orders.length > 0 && <ul className="cc-list">{orders.map(order => <li key={order.id}>
      {orderId ? <strong>Order {orderNumber(order.id)}</strong> : <Link className="cc-link" to={'/account/orders/' + order.id}>Order {orderNumber(order.id)}</Link>}
      <p>{orderDate.format(new Date(order.createdAt))} · {formatPrice(order.totalPaise / 100)} · {orderLabel(order)}</p>
      {orderId && <AccountOrderDetails order={order} changed={() => setRetry(value => value + 1)} />}
    </li>)}</ul>}
    {orderId && <Link className="cc-link" to="/account/orders">View order history</Link>}
    {!orderId && nextCursor && !failure && <button className="cc-link" type="button" disabled={loading}
      onClick={() => setCursor(nextCursor)}>Load older orders</button>}
  </Panel>
}
function Tracking() {
  const navigate = useNavigate()
  const [ref, setRef] = useState('')
  return <Panel title="Find an order"><p>Enter the reference from an order placed in this browser.</p><form className="ks-form" onSubmit={e => {
    e.preventDefault(); navigate('/order-status?ref=' + encodeURIComponent(ref.trim().toUpperCase()))
  }}><RequiredNote />
    <Field label="Order reference">
      <input name="order-reference" required maxLength={32} value={ref} placeholder="KS-1A2B3C4D5E6F7A8B" onChange={e => setRef(e.target.value)} />
    </Field>
    <button className="button button-primary" type="submit">Find order <Search size={16} aria-hidden="true" /></button></form></Panel>
}
export function PaymentSuccessful({ reference, amount, whatsApp, offerBox = false }: { reference: string; amount: number; whatsApp: boolean; offerBox?: boolean }) {
  return <Panel title="Payment successful">
    <p>Your payment was verified.</p><p>Reference {reference}</p>
    <p>Amount {formatOfferPrice(amount)}</p>
    {whatsApp && <p>We’ll send your confirmation on WhatsApp.</p>}
    {offerBox && <ChoiceLine />}
    <Link className="button button-primary" to="/shop-all#catalog">Continue shopping</Link>
  </Panel>
}
function PaymentStatus() {
  const [params] = useSearchParams()
  const { state } = useLocation()
  const orderId = params.get('order') ?? ''
  const reference = params.get('reference') ?? ''
  const [attempt, setAttempt] = useState<{ status: string; amount: number; whatsappOptIn?: boolean } | null>(null)
  const [checking, setChecking] = useState(true)
  const [refresh, setRefresh] = useState(0)
  const landing = /^[a-f0-9-]{36}$/i.test(orderId)
  useEffect(() => {
    if (landing) return
    const controller = new AbortController()
    setAttempt(null)
    setChecking(true)
    if (orderId && /^[a-f0-9-]{36}$/i.test(orderId)) {
      readCheckout<{ status: string; amountPaise: number; whatsappOptIn?: boolean }>(`/payments/attempts/${orderId}/status`, { signal: controller.signal })
        .then(data => { if (!controller.signal.aborted) setAttempt({ status: data.status, amount: data.amountPaise, whatsappOptIn: data.whatsappOptIn }) })
        .catch(() => {}).finally(() => { if (!controller.signal.aborted) setChecking(false) })
      return () => controller.abort()
    }
    let token = typeof state?.ownerToken === 'string' ? state.ownerToken : ''
    try { token ||= sessionStorage.getItem('ks-payment:' + reference) ?? '' } catch { /* State can still provide access. */ }
    if (!token || !/^[a-f0-9-]{36}$/i.test(reference)) {
      setChecking(false)
      return
    }
    readCheckout<{ status: string; amount: number }>(`/payments/attempts/${reference}/status`, {
      signal: controller.signal, headers: { 'Idempotency-Key': token },
    }).then(setAttempt).catch(() => {}).finally(() => { if (!controller.signal.aborted) setChecking(false) })
    return () => controller.abort()
  }, [landing, orderId, reference, refresh, state])
  // The order page reads the order from the server and shows what its stage says (never what the browser hints).
  if (landing) return <OrderLanding key={orderId} orderId={orderId} details={order => Array.isArray((order as { items?: unknown }).items) ? <AccountOrderDetails order={order as unknown as AccountOrder} /> : null} />
  if (checking) return <Panel title="Checking payment"><p role="status">Confirming your payment with the server.</p></Panel>
  if (attempt?.status === 'captured' || attempt?.status === 'PAID') {
    return <PaymentSuccessful reference={orderId || reference} amount={attempt.amount} whatsApp={attempt.whatsappOptIn === true} offerBox={state?.offerBox === true} />
  }
  const title = attempt?.status === 'PAYMENT_REVIEW' ? 'Payment under review'
    : ['pending', 'PENDING', 'CREATING', 'UNPAID'].includes(attempt?.status ?? '') ? 'Payment pending'
      : ['EXPIRED', 'HOLD_EXPIRED'].includes(attempt?.status ?? '') ? 'Order hold expired' : 'Payment unavailable'
  return <Panel title={title}>
    {orderId && <button type="button" className="cc-link" onClick={() => setRefresh(value => value + 1)}>Refresh status</button>}
    <Link className="cc-link" to="/checkout">Return to checkout</Link>
  </Panel>
}
const accountTools = [
  { to: '/account/orders', label: 'Order history', description: 'View your demo orders and item details.', icon: Package },
  { to: '/track-order', label: 'Track an order', description: 'Look up a demo order by its reference number.', icon: Search },
  { to: '/account/addresses', label: 'Saved addresses', description: 'Add or remove sample delivery addresses.', icon: MapPin },
  { to: '/account/wishlist', label: 'Wishlist', description: 'Browse the sweets you saved.', icon: Heart },
]

const titles: Record<string, string> = { 'payment/status': 'Payment status', checkout: 'Checkout', account: 'Your account', 'account/orders': 'Order history', 'account/addresses': 'Address book', 'order-status': 'Order status', 'track-order': 'Track your order' }
export function CustomerCommerce({ page, cart, cartTotal, products, addToCart, updateQuantity }: Props) {
  const { pathname } = useLocation()
  const accountOrderId = /^\/account\/orders\/([a-f0-9-]{36})\/?$/i.exec(pathname)?.[1]
  // The demo order pages are gone for signed-in shops: a confirmation link opens the order page, the rest the account's orders.
  const redirect = firebaseSignInEnabled ? oldOrderPageTarget(pathname) : null
  return <div className="customer-commerce module-content-wrap" data-clarity-mask="True" data-account-page={page === 'account' && firebaseSignInEnabled || undefined}><header><Link className="cc-link" to={page.startsWith('account/') ? '/account' : '/shop-all#catalog'}>{page.startsWith('account/') ? 'Back to account' : 'Back to shop'}</Link>
    <h1>{titles[page]}</h1></header>
    {page === 'checkout' && <Shop.Provider value={{ cart, products, addToCart, updateQuantity }}><CheckoutGate><Checkout cart={cart} cartTotal={cartTotal} /></CheckoutGate></Shop.Provider>}
    {page === 'account' && (firebaseSignInEnabled ? <Suspense fallback={<StoreLoading inline />}><FirebaseAccount /></Suspense> : <>
      <p className="cc-account-intro">Your demo orders, addresses and favourites are saved in this browser.</p>
      <nav aria-label="Account tools" className="cc-hub">
        {accountTools.filter(tool => demoAddressesEnabled || tool.to !== '/account/addresses').map(({ to, label, description, icon: Icon }) => (
          <Link key={to} to={to}>
            <Icon aria-hidden="true" />
            <span><strong>{label}</strong><small>{description}</small></span>
            <ArrowRight aria-hidden="true" />
          </Link>
        ))}
      </nav>
    </>)}
    {page === 'account/orders' && (firebaseSignInEnabled ? <AccountOrders /> : <History />)}
    {page === 'account/addresses' && (demoAddressesEnabled ? <AddressBook /> : <Panel title="Address book"><p>Delivery details can be saved to your account during checkout.</p></Panel>)}
    {redirect ? <Navigate to={redirect} replace /> : <>
    {page === 'order-status' && (firebaseSignInEnabled && accountOrderId
      ? <AccountOrders key={accountOrderId} orderId={accountOrderId} /> : <OrderDetails />)}
    {page === 'track-order' && <Tracking />}
    </>}
    {page === 'payment/status' && <PaymentStatus />}
  </div>
}
