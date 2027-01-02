import { adminPath } from '../data/adminRoute'
import { AdminFilters } from './AdminFilters'
import { lazy, Suspense, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ArrowRight, Boxes, ChartNoAxesColumnIncreasing, ClipboardList, Database as DatabaseIcon, History, IndianRupee, LayoutDashboard, Mail, Package, Percent, TicketPercent, Pencil, Search, Trash2, UserRoundCog, UserRoundX, X } from 'lucide-react'
import { categories, formatPrice } from '../data/storefront'
import { reportFieldError } from '../data/formValidation'
import { decimalOnly, digitsOnly, keepClean } from '../data/numberInput'
import StoreLoading from '../components/StoreLoading'
import { PhoneField, submittedPhone } from '../components/PhoneField'
import { Field, RequiredNote } from '../components/Field'
import { validImageUrl } from '../../shared/catalogImageSource'
import type { OrderWhatsApp } from '../../shared/whatsapp'
import { catalogProduct, categoryImage, fetchCatalog, notifyCatalogChanged } from '../data/catalogClient'
import { optimizedCloudinaryImage } from '../../shared/cloudinaryMedia'
import { fetchAdminSpecialOffers, formatOfferPrice, type SpecialOffer } from '../data/specialOfferClient'
import type { Product as CatalogProduct } from './ModulePages'
import { firebaseSignInEnabled } from '../data/firebaseConfig'
import './AdminPage.css'
import PaymentReview from './PaymentReview'
import { postgresCheckoutEnabled } from './PostgresCheckoutPayment'
import { SuperAdminManagement } from './SuperAdminManagement'
import { CustomerErasureAdmin } from './AdminCustomerErasure'
import { AdminProductRow } from '../components/AdminProductRow'
import { AnnouncementsAdmin } from './AdminAnnouncements'
import { AdminCourierCharge, CourierRefund, MarkSent, courierPanelShows, type OrderEmails, type SentAs } from './AdminCourierCharge'
import { AdminWhatsAppPanel, type WhatsAppMessages } from './AdminWhatsAppPanel'
import { mergeCharges, waitingForCharge, watchCharges } from '../data/chargeWatch'
import { AdminOrderAlert } from './AdminOrderAlert'
import { AdminCancelRefund, ConfirmedLink } from './AdminCancelRefund'
import { AdminOrderChecks, AdminOrderSteps, mailSent, type OrderMail } from './AdminOrderChecks'
import { ConfirmDelivery, type DeliveryCodeTimes } from './AdminDelivered'
import { orderNumberIn } from '../data/orderNumber'
import { CouponsAdmin } from './AdminCoupons'
import { orderCoupon } from './CouponCheckout'
import { OrderShareLine, TestShop } from './AdminCodeOwner'
import type { OrderShare } from '../../shared/codeGift'
import { AdminOrderMeta, adminStageOptions, stageFilterParam } from './AdminOrderStage'
import type { AdminOrderStageFields } from '../../shared/orderStages'
import { arrivalWindow } from '../data/deliveryText'
import { AdminAnalytics, AdminAudit } from './AdminReporting'
import AdminDatabase from './AdminDatabase'
import AdminHome from './AdminHome'
import GlassyDashboard, { GlassySurface } from '../components/ui/glassy-dashboard'

const navigation = [
  { name: 'Overview', path: adminPath, icon: LayoutDashboard },
  { name: 'Analytics', path: adminPath + '/analytics', icon: ChartNoAxesColumnIncreasing },
  { name: 'Audit log', path: adminPath + '/audit', icon: History },
  { name: 'Products', path: adminPath + '/products', icon: Package },
  { name: 'Offers', path: adminPath + '/offers', icon: Percent },
  { name: 'Coupons', path: adminPath + '/coupons', icon: TicketPercent },
  { name: 'Categories', path: adminPath + '/categories', icon: Boxes },
  { name: 'Order history', path: adminPath + '/orders', icon: ClipboardList },
  { name: 'Super Admin Management', path: adminPath + '/administrators', icon: UserRoundCog },
  { name: 'Delete customer data', path: adminPath + '/customer-data', icon: UserRoundX },
  { name: 'Database', path: adminPath + '/database', icon: DatabaseIcon },
  { name: 'Payment review', path: adminPath + '/payments', icon: IndianRupee },
  { name: 'Enquiries', path: adminPath + '/inquiries', icon: Mail },
]
const ordersSection = 'Order history'
const enquiriesSection = 'Enquiries'
const weights = ['250g', '500g', '1kg'] as const
const inquiryStages = ['New', 'In review', 'Resolved'] as const
// A timed slot shows its date and hours; a dispatch (courier) slot has a date only.
export function deliverySlotText(slot: { startsAt: string; endsAt: string }) {
  const date = slot.startsAt.slice(0, 10)
  return slot.startsAt.length > 10 ? `${date} · ${slot.startsAt.slice(11, 16)}–${slot.endsAt.slice(11, 16)} IST` : date
}
// The order's WhatsApp confirmation; null means the customer did not opt in.
export function whatsAppLabel(whatsapp: OrderWhatsApp) {
  if (!whatsapp) return 'Not chosen'
  if (whatsapp.state === 'SENT') return 'Sent'
  if (whatsapp.state === 'FAILED') return whatsapp.lastError ? `Failed (${whatsapp.lastError})` : 'Failed'
  return 'Waiting'
}
type StoreOrder = Partial<AdminOrderStageFields> & {
  reference: string; amountPaise: number; createdAt: string; orderStatus?: string
  providerOrderId?: string | null; providerPaymentId?: string | null; adminNote?: string | null
  whatsapp?: OrderWhatsApp
  emails?: OrderEmails
  mails?: OrderMail[]; paymentFailed?: { at: string | null; reason: string | null } | null
  whatsappMessages?: WhatsAppMessages
  dispatch?: SentAs | null
  deliveryCode?: DeliveryCodeTimes | null
  // The courier charge sent to the buyer on WhatsApp with a payment link.
  courierRefundDue?: boolean; courierRefundedAt?: string | null; courierRefundId?: string | null; courierRefundFailed?: boolean; deliveryChargePaise?: number | null; deliveryChargeStatus?: 'NONE' | 'SENT' | 'PAID'; deliveryLinkUrl?: string | null; deliveryPaidAt?: string | null
  // R17: the coupon snapshot (docs/coupon-codes-spec.md, asOrder).
  discountPaise?: number; coupon?: { code: string; percentOff: number } | null
  couponShare?: OrderShare | null
  quote: {
    pincode: string
    slot: { startsAt: string; endsAt: string }
    subtotalPaise: number
    deliveryPaise: number
    // The zone and expected window snapshotted when the order was placed; null on older orders, and the window on local ones.
    deliveryZoneName?: string | null; expectedFrom?: string | null; expectedTo?: string | null
    lines: { sku: string; name: string; weight: string; quantity: number; totalPaise: number }[]
    customer?: { recipient: string; email?: string; contact: string; street: string; country?: string; state: string; city: string; giftMessage?: string; receiverContact?: string; whatsappChecked?: boolean }
  } | null
}
type Inquiry = {
  id: string; name: string; email: string; subject: string; message: string; status: string; createdAt: string
  // Customer enquiries ('contact', or no source) are status-only; only admin-created ones can be edited.
  source?: 'contact' | 'admin'
  phone?: string | null
  location?: { country?: string; state?: string; city?: string; pincode?: string } | null
}

function imageFileData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('Could not read the image file.'))
    reader.readAsDataURL(file)
  })
}

function offerFileData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('Could not read the selected media file.'))
    reader.readAsDataURL(file)
  })
}

function EditDialog({ title, children, close, className = '' }: { title: string; children: ReactNode; close: () => void; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    const opener = document.activeElement
    dialog?.showModal()
    return () => {
      dialog?.close()
      // React has already removed the dialog, so the browser cannot hand focus back itself.
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [])
  return <dialog className={`ks-admin-dialog ${className}`.trim()} ref={ref} aria-labelledby="admin-edit-title" onCancel={(e) => { e.preventDefault(); close() }}>
    <header><h2 id="admin-edit-title">{title}</h2><button className="ks-admin-icon-btn" onClick={close} aria-label="Close editor"><X size={19} /></button></header>
    {children}
  </dialog>
}

function adminMutationHeaders(csrfToken: string) {
  return { 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken }
}

function mediaUploadLabel(image: File | null, video: File | null) {
  if (image && video) return 'Image and video'
  if (image) return 'Image'
  if (video) return 'Video'
  return ''
}

function useMediaPreview() {
  const [file, setFile] = useState<File | null>(null)
  const [url, setUrl] = useState<string>()

  useEffect(() => {
    const preview = file ? URL.createObjectURL(file) : undefined
    setUrl(preview)
    return () => { if (preview) URL.revokeObjectURL(preview) }
  }, [file])

  return { url, select: setFile }
}

function ProductEditor({ product, names, save, close, remove, csrfToken }: {
  csrfToken: string
  product: CatalogProduct | null
  names: Record<string, string>
  save: (product: CatalogProduct, media: string) => void
  close: () => void
  remove: (id: number) => void
}) {
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState('')
  const [bestSeller, setBestSeller] = useState(product?.bestSeller ?? false)
  const [error, setError] = useState('')
  const imagePreview = useMediaPreview()
  const videoPreview = useMediaPreview()
  const imageSrc = imagePreview.url ?? product?.image
  const videoSrc = (bestSeller ? videoPreview.url : undefined) ?? product?.videoUrl
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    const element = event.currentTarget
    const form = new FormData(element)
    const name = String(form.get('name') ?? '').trim()
    const description = String(form.get('description') ?? '').trim()
    const imageUrl = String(form.get('image') ?? '').trim()
    const upload = form.get('imageFile')
    const file = upload instanceof File && upload.size > 0 ? upload : null
    if (!name) return reportFieldError(element, 'name', 'Enter a product name.')
    if (!description) return reportFieldError(element, 'description', 'Enter a product description.')
    if (!file && (!imageUrl || !validImageUrl(imageUrl))) {
      return reportFieldError(element, 'image', 'Enter a valid HTTPS image URL or product asset path, or upload an image.')
    }
    const lowPrice = weights.find(weight => !(Number(form.get(weight)) >= 1)) // the number boxes are text now, so the old min=1 is checked here
    if (lowPrice) return reportFieldError(element, lowPrice, 'Enter a price of 1 rupee or more.')
    const pricePaise = Object.fromEntries(weights.map(weight => [weight, Math.round(Number(form.get(weight)) * 100)]))
    setSaving(true)
    setError('')

    try {
      const video = form.get('videoFile')
      const videoFile = video instanceof File && video.size > 0 ? video : null
      if (file && (file.size > 2 * 1024 * 1024 || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))) {
        throw new Error('Choose a JPEG, PNG or WebP file up to 2 MB.')
      }
      if (videoFile && (videoFile.size > 16 * 1024 * 1024 || !['video/mp4', 'video/webm'].includes(videoFile.type))) {
        throw new Error('Choose an MP4 or WebM bestseller video up to 16 MB.')
      }
      if (videoFile && !bestSeller) throw new Error('Mark this product as a bestseller before uploading its video.')
      if (videoFile && form.get('removeVideo') === 'on') throw new Error('Choose a new video or remove the current one, not both.')
      const media = mediaUploadLabel(file, videoFile)
      setUploading(media)
      const image = file ? { imageData: await imageFileData(file) } : { image: imageUrl }
      const videoData = videoFile
        ? { videoData: await offerFileData(videoFile) }
        : form.get('removeVideo') === 'on' ? { videoData: null } : {}
      const response = await fetch(product ? `/api/v1/admin/products/${product.id}` : '/api/v1/admin/products', {
        method: product ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', ...adminMutationHeaders(csrfToken) },
        body: JSON.stringify({ name, category: form.get('category'), description, pricePaise,
          bestSeller, inStock: form.get('stockStatus') === 'in', ...image, ...videoData }),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body?.data) throw new Error(body?.error?.message ?? 'Product could not be saved.')
      save(catalogProduct(body.data), media)
      notifyCatalogChanged()
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Product could not be saved.')
    } finally {
      setUploading('')
      setSaving(false)
    }
  }
  async function archive() {
    if (!product || saving || !window.confirm(`Remove ${product.name} from the storefront?`)) return
    setSaving(true)

    try {
      const response = await fetch(`/api/v1/admin/products/${product.id}`, { method: 'DELETE', headers: { ...adminMutationHeaders(csrfToken) } })
      if (response.status !== 204) throw new Error('Product could not be removed.')
      remove(product.id)
      notifyCatalogChanged()
    } catch (err) {
      console.error(err instanceof Error ? err.message : 'Product could not be removed.')
    } finally { setSaving(false) }
  }
  return <EditDialog title={product ? 'Edit product' : 'Add product'} close={() => { if (!saving) close() }}>
    <form className="ks-form" onSubmit={submit}>
      <RequiredNote />
      <Field label="Product name"><input name="name" required pattern=".*\S.*" maxLength={80} defaultValue={product?.name} data-error="Enter a product name" /></Field>
      <Field label="Category"><select name="category" defaultValue={product?.category}>{Object.entries(names).filter(([name]) => name !== 'Gift Boxes').map(([name, label]) => <option key={name} value={name}>{label}</option>)}</select></Field>
      <Field label="Description"><textarea name="description" required rows={4} maxLength={1200} defaultValue={product?.description} /></Field>
      <Field label="Stock status"><select name="stockStatus" defaultValue={product?.inStock === false ? 'out' : 'in'}>
        <option value="in">In stock</option><option value="out">Out of stock</option>
      </select></Field>
      <Field label="Image URL or asset path"><input name="image" maxLength={1024} defaultValue={product?.image} /></Field>
      <Field label="Upload an image"><input name="imageFile" type="file" accept="image/jpeg,image/png,image/webp" disabled={saving}
        onChange={event => {
          imagePreview.select(event.currentTarget.files?.[0] ?? null)
          const source = event.currentTarget.form?.elements.namedItem('image')
          if (source instanceof HTMLInputElement) source.setCustomValidity('')
        }} /></Field>
      {imageSrc && <img className="ks-admin-product-photo" src={imageSrc} alt={imagePreview.url ? 'Selected product image preview' : 'Current product image'} />}
      <fieldset><legend>Price by weight in rupees</legend><div className="ks-admin-prices">{weights.map((w) => <Field key={w} label={w}><input name={w} required inputMode="decimal" pattern="[0-9]+(\.[0-9]{1,2})?" maxLength={20} autoComplete="off" data-error="Enter a price like 250 or 250.50" onChange={keepClean(text => decimalOnly(text, 2, 9))} defaultValue={product?.prices[w]} /></Field>)}</div></fieldset>
      <label className="ks-admin-checkbox"><input name="bestSeller" type="checkbox" checked={bestSeller} onChange={event => {
        setBestSeller(event.target.checked)
        if (!event.target.checked) videoPreview.select(null)
      }} /> Show in bestsellers</label>
      <fieldset disabled={saving}>
        <legend>Bestseller video</legend>
        {bestSeller && <Field label="Upload a video"><input name="videoFile" type="file" accept="video/mp4,video/webm"
          onChange={event => videoPreview.select(event.currentTarget.files?.[0] ?? null)} /></Field>}
        {videoSrc && <video key={videoSrc} className="ks-admin-product-video" src={videoSrc} poster={imageSrc}
          aria-label={videoPreview.url && bestSeller ? 'Selected product video preview' : 'Current product video'} controls playsInline preload="metadata" />}
        {product?.videoUrl && <label className="ks-admin-checkbox"><input name="removeVideo" type="checkbox" /> Remove current video</label>}
        <small>Mark this product as a bestseller to upload an MP4 or WebM video up to 16 MB.</small>
      </fieldset>
      <p role="status" hidden={!uploading}>{uploading && `Uploading ${uploading.toLowerCase()}…`}</p>
      {error && <p role="alert">{error}</p>}
      <button className="ks-admin-primary" type="submit" disabled={saving} aria-busy={saving}>{saving ? 'Saving…' : 'Save product'}</button>
      {product && <button className="ks-admin-edit" type="button" onClick={archive} disabled={saving}>Archive product</button>}
    </form>
  </EditDialog>
}

type CategoryRow = { name: string; slug: string; image?: string; customImage?: boolean }
const pictureRule = 'Use a JPEG, PNG or WebP picture up to 2 MB.'
const categoryPicture = (image: string) => optimizedCloudinaryImage(categoryImage(image), 160)

// Add (row null) or edit a category. Save sends the name, then the picture; in the preview only the name.
export function CategoryEditor({ row, persistent, csrfToken, taken, close, saved }: {
  row: CategoryRow | null
  persistent: boolean
  csrfToken: string
  taken: (name: string) => boolean
  close: () => void
  // done false: the name is saved and the dialog stays open for the picture.
  saved: (name: string, done: boolean) => void
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [name, setName] = useState(row?.name ?? '')
  const [file, setFile] = useState<File | null>(null)
  const preview = useMediaPreview()
  // What the server holds, so a retry after a failed picture sends only the picture.
  const [kept, setKept] = useState(row && { slug: row.slug, name: row.name })
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const picked = input.files?.[0] ?? null
    const fits = !picked || (picked.size <= 2 * 1024 * 1024 && ['image/jpeg', 'image/png', 'image/webp'].includes(picked.type))
    input.setCustomValidity('')
    setFile(fits ? picked : null)
    preview.select(fits ? picked : null)
    if (!fits && input.form) reportFieldError(input.form, 'imageFile', pictureRule)
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const form = event.currentTarget
    const value = (form.elements.namedItem('name') as HTMLInputElement).value.trim()
    if (!value) return reportFieldError(form, 'name', 'Enter a category name.')
    if (value !== kept?.name && taken(value)) return reportFieldError(form, 'name', 'Choose a different category name.')
    if (!persistent) return saved(value, true)
    const remove = !file && (form.elements.namedItem('removeImage') as HTMLInputElement | null)?.checked
    setSaving(true)
    setError('')
    let current = kept
    let renamed = false
    try {
      if (!current || current.name !== value) {
        const response = await fetch('/api/v1/admin/categories' + (current ? '/' + encodeURIComponent(current.slug) : ''), {
          method: current ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json', ...adminMutationHeaders(csrfToken) },
          body: JSON.stringify({ name: value }),
        })
        if (response.status === 409) return reportFieldError(form, 'name', 'Choose a different category name.')
        const body = await response.json().catch(() => null)
        if (!response.ok || body?.data?.name !== value || typeof body.data.slug !== 'string' || (current && body.data.slug !== current.slug)) {
          throw new Error('Category could not be saved. Try again.')
        }
        current = { slug: body.data.slug, name: value }
        setKept(current)
        renamed = true
      }
      if (file || remove) {
        const response = await fetch(`/api/v1/admin/categories/${encodeURIComponent(current.slug)}/image`, file
          ? { method: 'PUT', headers: { 'Content-Type': 'application/json', ...adminMutationHeaders(csrfToken) },
            body: JSON.stringify({ imageData: await imageFileData(file) }) }
          : { method: 'DELETE', headers: adminMutationHeaders(csrfToken) })
        const body = await response.json().catch(() => null)
        if (!response.ok || !body?.data) {
          throw new Error(body?.error?.code === 'INVALID_IMAGE' ? pictureRule : 'The picture could not be saved. Try again.')
        }
      }
      saved(value, true)
    } catch (problem) {
      if (renamed) saved(value, false)
      setError(renamed ? "The name was saved, but the picture wasn't. Try again."
        : problem instanceof Error ? problem.message : 'Category could not be saved. Try again.')
    } finally { setSaving(false) }
  }
  return <EditDialog title={row ? 'Edit category' : 'Add category'} close={() => { if (!saving) close() }}>
    <form className="ks-form" onSubmit={submit}>
      <RequiredNote />
      {/* .*\S.* (any non-space): the old ".*S.*" lost its backslash and wanted a capital S. */}
      <Field label="Category name">
        <input name="name" required maxLength={80} pattern=".*\S.*" data-error="Enter a category name" defaultValue={row?.name}
          onChange={event => setName(event.currentTarget.value.trim())} />
      </Field>
      {persistent && <fieldset className="ks-admin-picture" disabled={saving}>
        <legend>Picture</legend>
        {row?.image && <img className="ks-admin-category-photo" src={categoryPicture(row.image)} alt={`Current picture for ${row.name}`} />}
        <Field label="Choose a picture" hint="JPEG, PNG or WebP, up to 2 MB.">
          <input name="imageFile" type="file" accept="image/jpeg,image/png,image/webp" onChange={choose} />
        </Field>
        {preview.url && <img className="ks-admin-category-photo" src={preview.url} alt={`Chosen picture for ${name || 'the new category'}`} />}
        {row?.customImage && <label className="ks-admin-checkbox"><input name="removeImage" type="checkbox" /> Remove picture</label>}
      </fieldset>}
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="ks-admin-primary" disabled={saving} aria-busy={saving}>{saving ? 'Saving…' : persistent ? 'Save category' : 'Save preview changes'}</button>
    </form>
  </EditDialog>
}

export function CategoryDelete({ row, csrfToken, close, deleted }: {
  row: CategoryRow
  csrfToken: string
  close: () => void
  deleted: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function remove() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/v1/admin/categories/' + encodeURIComponent(row.slug), { method: 'DELETE', headers: adminMutationHeaders(csrfToken) })
      if (response.status === 204) return deleted()
      setError(response.status === 409 ? `Move or archive the products in ${row.name} first.` : 'Category could not be deleted. Try again.')
    } catch { setError('Category could not be deleted. Try again.') }
    finally { setBusy(false) }
  }
  return <EditDialog title="Delete category" close={() => { if (!busy) close() }}>
    <p>{`Delete ${row.name}? Shoppers won't see this category any more. You can bring it back by adding the same name again.`}</p>
    {error && <p role="alert">{error}</p>}
    <div className="ks-admin-dialog-actions">
      <button type="button" className="ks-admin-primary" onClick={remove} disabled={busy} aria-busy={busy}>Delete category</button>
      <button type="button" className="ks-admin-edit" onClick={close} disabled={busy}>Cancel</button>
    </div>
  </EditDialog>
}

function SpecialOfferEditor({ offer, csrfToken, close, save, remove }: {
  offer: SpecialOffer | null
  csrfToken: string
  close: () => void
  save: (offer: SpecialOffer, media: string) => void
  remove: (id: number) => void
}) {
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState('')
  const [error, setError] = useState('')
  const imagePreview = useMediaPreview()
  const videoPreview = useMediaPreview()
  const imageSrc = imagePreview.url ?? offer?.imageUrl
  const videoSrc = videoPreview.url ?? offer?.videoUrl

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const element = event.currentTarget
    const form = new FormData(element)
    const title = String(form.get('title') ?? '').trim()
    const description = String(form.get('description') ?? '').trim()
    const details = String(form.get('details') ?? '').trim()
    const basePrice = String(form.get('basePrice') ?? '').trim()
    const discountPercent = Number(form.get('discountPercent'))
    if (!title) return reportFieldError(element, 'title', 'Enter an offer title.')
    if (!description) return reportFieldError(element, 'description', 'Enter a short description.')
    if (!details) return reportFieldError(element, 'details', 'Enter the offer details.')
    if (discountPercent > 90) return reportFieldError(element, 'discountPercent', 'Enter a whole number from 0 to 90.')
    if (basePrice && !(Number(basePrice) >= 1)) return reportFieldError(element, 'basePrice', 'Enter a price of 1 rupee or more.')
    if (!basePrice && discountPercent > 0) {
      const price = element.elements.namedItem('basePrice')
      if (price instanceof HTMLInputElement) price.focus()
      setError('Enter the original price to apply a discount.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const image = form.get('imageFile')
      const video = form.get('videoFile')
      const imageFile = image instanceof File && image.size ? image : null
      const videoFile = video instanceof File && video.size ? video : null
      if (imageFile && (imageFile.size > 2 * 1024 * 1024 || !['image/jpeg', 'image/png', 'image/webp'].includes(imageFile.type))) {
        throw new Error('Choose a JPEG, PNG or WebP cover image up to 2 MB.')
      }
      if (videoFile && (videoFile.size > 16 * 1024 * 1024 || !['video/mp4', 'video/webm'].includes(videoFile.type))) {
        throw new Error('Choose an MP4 or WebM video up to 16 MB.')
      }
      if (imageFile && form.get('removeImage') === 'on') throw new Error('Choose a new cover image or remove the current one, not both.')
      if (videoFile && form.get('removeVideo') === 'on') throw new Error('Choose a new video or remove the current one, not both.')
      const media = mediaUploadLabel(imageFile, videoFile)
      setUploading(media)

      const payload: Record<string, unknown> = {
        kind: form.get('kind'),
        title,
        description,
        details,
        basePricePaise: basePrice ? Math.round(Number(basePrice) * 100) : null,
        discountPercent,
        published: form.get('published') === 'on',
      }
      if (imageFile) payload.imageData = await offerFileData(imageFile)
      else if (form.get('removeImage') === 'on') payload.imageData = null
      if (videoFile) payload.videoData = await offerFileData(videoFile)
      else if (form.get('removeVideo') === 'on') payload.videoData = null

      const response = await fetch(offer ? `/api/v1/admin/offers/${offer.id}` : '/api/v1/admin/offers', {
        method: offer ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', ...adminMutationHeaders(csrfToken) },
        body: JSON.stringify(payload),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body?.data) throw new Error(body?.error?.message ?? 'Offer could not be saved.')
      save(body.data as SpecialOffer, media)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Offer could not be saved.')
    } finally {
      setUploading('')
      setSaving(false)
    }
  }

  async function archive() {
    if (!offer || saving || !window.confirm(`Remove "${offer.title}" from current offers?`)) return
    setSaving(true)
    setError('')
    try {
      const response = await fetch(`/api/v1/admin/offers/${offer.id}`, {
        method: 'DELETE',
        headers: { ...adminMutationHeaders(csrfToken) },
      })
      if (response.status !== 204) {
        const body = await response.json().catch(() => null)
        throw new Error(body?.error?.message ?? 'Offer could not be removed.')
      }
      remove(offer.id)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Offer could not be removed.')
    } finally {
      setSaving(false)
    }
  }

  return <EditDialog className="ks-admin-offer-dialog" title={offer ? 'Edit offer' : 'Create offer'} close={() => { if (!saving) close() }}>
    <form className="ks-form" onSubmit={submit}>
      <RequiredNote />
      <Field label="Offer title"><input name="title" required maxLength={100} defaultValue={offer?.title} /></Field>
      <Field label="Offer type"><select name="kind" defaultValue={offer?.kind ?? 'combo'}><option value="combo">Combo offer</option><option value="special">Special offer</option></select></Field>
      <Field label="Short description"><textarea name="description" rows={3} required maxLength={700} defaultValue={offer?.description} /></Field>
      <Field label="Offer details and what's included"><textarea name="details" rows={5} required maxLength={5000} defaultValue={offer?.details} /></Field>
      <fieldset><legend>Pricing and discount</legend>
        <div className="ks-form-pair">
          <Field label="Original combo price (₹)" hint="Use your lowest price of the last 30 days. Customers see it crossed out."><input name="basePrice" inputMode="decimal" pattern="[0-9]+(\.[0-9]{1,2})?" maxLength={20} autoComplete="off" data-error="Enter a price like 750 or 750.50" onChange={keepClean(text => decimalOnly(text, 2, 9))}
            defaultValue={offer?.basePricePaise == null ? '' : (offer.basePricePaise / 100).toFixed(2)} /></Field>
          <Field label="Discount (%)"><input name="discountPercent" inputMode="numeric" pattern="[0-9]{1,2}" maxLength={20} autoComplete="off" data-error="Enter a whole number from 0 to 90" onChange={keepClean(text => digitsOnly(text, 2))} required defaultValue={offer?.discountPercent ?? 0} /></Field>
        </div>
        <small>Leave the original price blank for custom combos quoted by the shop. The discounted price is calculated from the original price.</small>
      </fieldset>
      <fieldset disabled={saving}><legend>Offer media</legend>
        <Field label="Upload cover image"><input name="imageFile" type="file" accept="image/jpeg,image/png,image/webp"
          onChange={event => imagePreview.select(event.currentTarget.files?.[0] ?? null)} /></Field>
        {imageSrc && <img className="ks-admin-offer-image" src={imageSrc} alt={imagePreview.url ? 'Selected cover image preview' : 'Current cover image'} />}
        {offer?.imageUrl && <label className="ks-admin-checkbox"><input name="removeImage" type="checkbox" /> Remove current cover image</label>}
        <Field label="Upload a video"><input name="videoFile" type="file" accept="video/mp4,video/webm"
          onChange={event => videoPreview.select(event.currentTarget.files?.[0] ?? null)} /></Field>
        {videoSrc && <video key={videoSrc} className="ks-admin-offer-video" src={videoSrc} poster={imageSrc ?? undefined}
          aria-label={videoPreview.url ? 'Selected offer video preview' : 'Current offer video'} controls playsInline preload="metadata" />}
        {offer?.videoUrl && <label className="ks-admin-checkbox"><input name="removeVideo" type="checkbox" /> Remove current video</label>}
        <small>Images: JPEG, PNG or WebP up to 2 MB. Videos: MP4 or WebM up to 16 MB.</small>
        <small>The cover image displays while the video loads.</small>
      </fieldset>
      <label className="ks-admin-checkbox"><input name="published" type="checkbox" defaultChecked={offer?.published ?? false} /> Publish this offer on the storefront</label>
      {error && <p role="alert">{error}</p>}
      <p role="status" hidden={!uploading}>{uploading && `Uploading ${uploading.toLowerCase()}…`}</p>
      <button className="ks-admin-primary" type="submit" disabled={saving} aria-busy={saving}>{saving ? 'Saving…' : offer ? 'Save offer' : 'Create offer'}</button>
      {offer && <button className="ks-admin-edit ks-admin-remove" type="button" onClick={() => void archive()} disabled={saving}>Remove offer</button>}
    </form>
  </EditDialog>
}

function SpecialOffersAdmin({ csrfToken }: { csrfToken: string }) {
  const [offers, setOffers] = useState<SpecialOffer[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [editing, setEditing] = useState<SpecialOffer | null | undefined>()
  const [notice, setNotice] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    fetchAdminSpecialOffers(controller.signal).then(items => {
      if (!controller.signal.aborted) { setOffers(items); setStatus('ready') }
    }).catch(error => {
      if (!controller.signal.aborted) {
        setStatus('failed')
        setNotice(error instanceof Error ? error.message : 'Offers could not be loaded.')
      }
    })
    return () => controller.abort()
  }, [])

  return <section className="ks-admin-panel">
    <div className="ks-admin-panel-title"><h2>Special and combo offers</h2>
      <button className="ks-admin-primary" type="button" onClick={() => setEditing(null)}>Create offer</button>
    </div>
    <p className="ks-form-note">Manage public offer details, discounts, publishing and media.</p>
    {notice && <p className="ks-admin-note" role={status === 'failed' ? 'alert' : 'status'}>{notice}</p>}
    {status === 'loading' && <p className="ks-admin-note" role="status">Loading offers…</p>}
    {status === 'ready' && !offers.length && <p className="ks-admin-empty">No offers yet. Create one to show it in the storefront.</p>}
    {offers.map(offer => <article className="ks-admin-row ks-admin-offer-row" key={offer.id}>
      {offer.imageUrl && <img className="ks-admin-offer-thumb" src={offer.imageUrl} alt="" />}
      <div><small>{offer.kind === 'combo' ? 'Combo offer' : 'Special offer'} · {offer.published ? 'Published' : 'Draft'}</small>
        <h3>{offer.title}</h3>
        <p>{offer.offerPricePaise === null ? 'Quote on request' : `${formatOfferPrice(offer.offerPricePaise)}${offer.discountPercent ? ` · ${offer.discountPercent}% off` : ''}`}</p>
      </div>
      <button className="ks-admin-edit" type="button" onClick={() => setEditing(offer)} aria-label={`Edit ${offer.title}`}><Pencil size={14} /> Edit</button>
    </article>)}
    {editing !== undefined && <SpecialOfferEditor csrfToken={csrfToken} offer={editing} close={() => setEditing(undefined)}
      save={(next, media) => {
        setOffers(items => editing ? items.map(item => item.id === next.id ? next : item) : [...items, next])
        setEditing(undefined)
        setNotice((media ? media + ' uploaded. Offer saved.' : editing ? 'Offer saved.' : 'Offer created.') + shoppersSee)
        notifyCatalogChanged()
      }}
      remove={id => {
        setOffers(items => items.filter(item => item.id !== id))
        setEditing(undefined)
        setNotice('Offer removed from the storefront.' + shoppersSee)
        notifyCatalogChanged()
      }} />}
  </section>
}

/** The name a chat greets: it goes to the order's contact, which on a gift with a receiver's number is the buyer, not the receiver. */
export const chatName = (customer?: { recipient?: string; receiverContact?: string } | null) => customer?.receiverContact ? undefined : customer?.recipient

/** How many WhatsApp codes the last 24 hours used (the count starts with the first code, not at midnight). Amber from 100 on:
 * when all are used, new customers can't check a number. */
export function codesTodayLine(codes?: { today: number; limit: number }) {
  if (!codes) return null
  const { today, limit } = codes
  if (today >= limit) return { warn: true, text: `All ${limit} WhatsApp codes are used. New customers must call to order. Codes start again within 24 hours.` }
  const warn = today >= 100
  return { warn, text: `WhatsApp codes used in 24 hours: ${today} of ${limit}${warn ? '. When all are used, new customers must call to order.' : ''}` }
}

/** The WhatsApp chat that answers a customer's message, sent from the shop's own phone. */
const replyChat = ({ name, phone, message }: Inquiry) => {
  const order = orderNumberIn(message)
  const text = `Hello ${name.trim().split(/\s+/)[0] || 'there'}, thank you for your message to Sri Kanagadhara Sweets${order ? ` about your order ${order}` : ''}. `
  return `https://wa.me/${phone?.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`
}

export function Queue({ items, stages, update, remove, restore, pending, archived, edit, extra, notice, openOrder }: {
  items: Inquiry[]; stages: readonly string[]; update: (id: string, stage: string) => void
  remove: (id: string) => void; restore: (id: string) => void; pending: boolean; archived: boolean
  edit?: (item: Inquiry) => void; extra?: ReactNode; notice?: ReactNode; openOrder?: (orderNumber: string) => void
}) {
  const [filter, setFilter] = useState('')
  const [query, setQuery] = useState('')
  const term = query.trim().toLowerCase()
  const visible = items.filter(item => (!filter || item.status === filter) &&
    [item.id, item.subject, item.name, item.email, item.phone, item.location?.city].some(value => value?.toLowerCase().includes(term)))
  return <div className="ks-admin-queue">
    <AdminFilters at={1} active={Number(Boolean(filter)) + Number(archived)}
      lead={<label>Search this page<input className="ks-control" name="inquiry-search" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Reference, topic or customer" /></label>}>
      <label>Status<select className="ks-control" name="inquiry-status-filter" value={filter} onChange={(e) => setFilter(e.target.value)}><option value="">All statuses</option>{stages.map((s) => <option key={s}>{s}</option>)}</select></label>
      {extra}
    </AdminFilters>
    {notice}
    {visible.map((item) => <article key={item.id} className="ks-admin-row">
      <div><small>{new Date(item.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</small>
        <h3>{item.subject}</h3><p>{[item.name, item.email, item.phone].filter(Boolean).join(' · ')}</p><p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.message}</p>
        {item.location && <p>{[item.location.city, item.location.state, item.location.pincode, item.location.country].filter(Boolean).join(', ')}</p>}
        <small>{item.id}</small>
        {openOrder && orderNumberIn(item.message) && <button className="ks-admin-edit" type="button"
          onClick={() => openOrder(orderNumberIn(item.message)!)}>Open this order</button>}
      </div>
      <div className="ks-admin-record-actions">
        {archived ? <button className="ks-admin-edit" type="button" disabled={pending}
          onClick={() => restore(item.id)}>Restore</button> : <>
        {item.phone && <a className="ks-admin-edit" href={replyChat(item)} target="_blank" rel="noopener noreferrer" aria-label={`Reply on WhatsApp to ${item.name}`}>Reply on WhatsApp</a>}
        {edit && item.source === 'admin' && <button className="ks-admin-edit" type="button" disabled={pending} onClick={() => edit(item)}>Edit</button>}
        <select className="ks-control" name={`inquiry-status-${item.id}`} value={item.status} disabled={pending} aria-label={`Status for ${item.subject}`} onChange={(e) => update(item.id, e.target.value)}>{stages.map((s) => <option key={s}>{s}</option>)}</select>
        <button className="ks-admin-edit ks-admin-remove" type="button" disabled={pending}
          aria-label={`Remove enquiry ${item.id}`} onClick={() => remove(item.id)}>Archive</button></>}
      </div>
    </article>)}
    {!notice && !visible.length && <p className="ks-admin-empty">{items.length ? 'No enquiries match these filters.' : archived ? 'No archived enquiries.' : 'No enquiries have been recorded yet.'}</p>}
  </div>
}

export function EnquiryEditor({ item, csrfToken, save, close }: {
  item: Inquiry | null; csrfToken: string; save: () => void; close: () => void
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [requestId] = useState(() => crypto.randomUUID())
  // New enquiries start at +91; an older enquiry with a foreign number keeps the full international field until a code is picked, so saving never changes it.
  const stored = item?.phone ?? ''
  const indian = !stored || /^\+91[6-9]\d{9}$/.test(stored)
  const phoneCountry = indian ? 'India' : 'International'
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const form = new FormData(event.currentTarget)
    const fields = Object.fromEntries(form)
    const phone = submittedPhone(event.currentTarget) || undefined // the code the picker shows, so a picked country counts
    setSaving(true)
    setError('')
    try {
      const response = await fetch('/api/v1/admin/inquiries' + (item ? '/' + item.id : ''), {
        method: item ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', ...adminMutationHeaders(csrfToken), ...(!item && { 'Idempotency-Key': requestId }) },
        body: JSON.stringify({ ...fields, phone }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new Error(body?.error?.message ?? 'The enquiry could not be saved.')
      }
      save()
    } catch (error) { setError(error instanceof Error ? error.message : 'The enquiry could not be saved.') }
    finally { setSaving(false) }
  }
  return <EditDialog title={item ? 'Edit enquiry' : 'Add enquiry'} close={() => { if (!saving) close() }}>
    <form className="ks-form" onSubmit={submit}>
      <RequiredNote />
      <Field label="Customer name"><input name="name" required maxLength={100} defaultValue={item?.name} /></Field>
      <Field label="Email"><input name="email" type="email" required maxLength={254} defaultValue={item?.email} placeholder="name@example.com" /></Field>
      <PhoneField label="Phone" country={phoneCountry} defaultValue={indian ? stored.slice(3) : stored} />
      <Field label="Topic"><input name="subject" required maxLength={100} defaultValue={item?.subject} /></Field>
      <Field label="Message"><textarea name="message" required maxLength={1500} rows={4} defaultValue={item?.message} /></Field>
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="ks-admin-primary" disabled={saving} aria-busy={saving}>{saving ? 'Saving…' : 'Save enquiry'}</button>
    </form>
  </EditDialog>
}

function OrderNoteEditor({ order, csrfToken, save, close }: {
  order: StoreOrder; csrfToken: string; save: (note: string | null) => void; close: () => void
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const note = new FormData(event.currentTarget).get('note')
    setSaving(true)
    setError('')
    try {
      const response = await fetch('/api/v1/admin/orders/' + order.reference, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', ...adminMutationHeaders(csrfToken) },
        body: JSON.stringify({ note }),
      })
      if (!response.ok) throw new Error()
      const { data } = await response.json()
      save(data.adminNote)
    } catch { setError('The order note could not be saved.') }
    finally { setSaving(false) }
  }
  return <EditDialog title="Edit order note" close={() => { if (!saving) close() }}>
    <form className="ks-form" onSubmit={submit}>
      <Field label="Internal note"><textarea name="note" maxLength={500} rows={4} defaultValue={order.adminNote ?? ''} /></Field>
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="ks-admin-primary" disabled={saving} aria-busy={saving}>{saving ? 'Saving…' : 'Save note'}</button>
    </form>
  </EditDialog>
}

const firebaseWorkspaceEnabled = import.meta.env.VITE_LOCAL_FIREBASE_ADMIN === '1'
const FirebaseAccount = lazy(() => import('./FirebaseAccount'))
type AdminControls = { signOut: () => void; busy: boolean; csrfToken: string; photoUrl?: string }
type OperatingStatus = { catalogSource?: 'bundled' | 'postgres'; checkoutMode?: 'disabled' | 'razorpay_test' }
export default function AdminPage() {
  return firebaseSignInEnabled
    ? <Suspense fallback={<StoreLoading />}>
      <FirebaseAccount admin renderAdmin={controls => <VerifiedWorkspace {...controls} />}
        wrapSignIn={firebaseWorkspaceEnabled ? undefined : panel => <GlassySurface><div className="gd-foundation">{panel}</div></GlassySurface>} />
    </Suspense>
    : <GlassySurface><main className="ks-admin-login"><section>
      <h1>Super Admin</h1>
      <p role="status">Google sign-in is unavailable in this environment.</p>
      <Link to="/">Back to the shop</Link>
    </section></main></GlassySurface>
}

function VerifiedWorkspace(controls: AdminControls) {
  const [state, setState] = useState<'checking' | 'postgres' | 'local' | 'pilot' | 'denied' | 'unavailable'>('checking')
  const [retry, setRetry] = useState(0)
  const [administratorManagement, setAdministratorManagement] = useState(false)
  const [operating, setOperating] = useState<OperatingStatus>({})
  useEffect(() => {
    const pending = new AbortController()
    fetch('/api/v1/admin/workspace', { cache: 'no-store', signal: pending.signal }).then(async response => {
      if (pending.signal.aborted) return
      if (response.status === 403 || response.status === 401) return setState('denied')
      if (response.status === 404 && firebaseWorkspaceEnabled) return setState('local')
      if (response.status === 404 && postgresCheckoutEnabled) return setState('pilot')
      const { data } = response.ok ? await response.json() : {}
      if (pending.signal.aborted) return
      if (data?.source !== 'postgres') return setState('unavailable')
      setAdministratorManagement(data.administratorManagement === true)
      setOperating({
        catalogSource: data.catalogSource === 'bundled' || data.catalogSource === 'postgres' ? data.catalogSource : undefined,
        checkoutMode: data.checkoutMode === 'disabled' || data.checkoutMode === 'razorpay_test' ? data.checkoutMode : undefined,
      })
      setState('postgres')
    }).catch(() => { if (!pending.signal.aborted) setState('unavailable') })
    return () => pending.abort()
  }, [retry, controls.csrfToken])
  if (state === 'postgres' || state === 'local') return <AdminWorkspace {...controls} persistent={state === 'postgres'} administratorManagement={administratorManagement} operating={operating} />
  return <GlassySurface><main className="ks-admin-login"><section>
    <h1>Super Admin</h1>
    {state === 'pilot' && <PaymentReview csrfToken={controls.csrfToken} />}
    <p role="status">{state === 'checking' ? 'Verifying administrator access…' :
      state === 'denied' ? 'Administrator access has expired or been revoked. Sign in again.' :
      state === 'pilot' ? 'Signed in as the authorized Super Admin.' : 'The management dashboard is unavailable.'}</p>
    {state === 'unavailable' && <button type="button" onClick={() => { setState('checking'); setRetry(value => value + 1) }}>Retry</button>}
    {state !== 'checking' && <button type="button" disabled={controls.busy} onClick={controls.signOut}>Sign out</button>}
  </section></main></GlassySurface>
}

// The storefront's product, category and offer reads are cached for a minute, so a save says when shoppers see it.
const shoppersSee = ' Shoppers see the change within about a minute.'

function useStorefrontCatalog(enabled: boolean) {
  const [products, setProducts] = useState<CatalogProduct[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!enabled) return
    const request = new AbortController()
    fetchCatalog(request.signal).then(items => {
      if (!request.signal.aborted) {
        setProducts(items)
        setFailed(false)
      }
    }).catch(() => {
      if (!request.signal.aborted) setFailed(true)
    })
    return () => request.abort()
  }, [attempt, enabled])

  return {
    products, failed,
    retry() { setFailed(false); setAttempt(value => value + 1) },
  }
}

function StorefrontCatalogPreview({ products, failed, retry }: ReturnType<typeof useStorefrontCatalog>) {
  return <section className="ks-admin-panel" aria-labelledby="admin-storefront-catalog">
    <div className="ks-admin-panel-title">
      <h2 id="admin-storefront-catalog">Live storefront catalog</h2>
      <span>Read only</span>
    </div>
    {failed && <button type="button" className="ks-admin-edit" onClick={retry}>Retry storefront catalog</button>}
    {!failed && products === null && <p role="status">Loading storefront products…</p>}
    {products?.length === 0 && <p className="ks-admin-empty">The storefront catalog has no published products.</p>}
    {products?.map(product => <article className="ks-admin-row" key={product.id}>
      <div>
        <small>{product.category}{product.bestSeller && ' · Bestseller'}</small>
        <h3>{product.name}</h3>
        <p>{weights.map(weight => weight + ' ' + formatPrice(product.prices[weight])).join(' · ')}</p>
      </div>
      <span className="ks-admin-pill">{product.inStock === false ? 'Out of stock' : 'In stock'}</span>
    </article>)}
  </section>
}

function AdminWorkspace({ signOut, busy, csrfToken, photoUrl, persistent, administratorManagement, operating }: AdminControls & {
  persistent: boolean; administratorManagement: boolean; operating: OperatingStatus
}) {
  const path = useLocation().pathname.replace(/\/+$/, '')
  const navigate = useNavigate()
  // Delivery quotes and Payment review need the PostgreSQL order routes (R16 §13); their badges count what waits there.
  const orderRoutes = persistent && postgresCheckoutEnabled
  const [quoteCounts, setQuoteCounts] = useState<{ waiting: number; toRefund: number } | null>(null)
  useEffect(() => {
    if (!orderRoutes) return
    const request = new AbortController()
    fetch('/api/v1/admin/delivery-quotes', { cache: 'no-store', signal: request.signal })
      .then(response => response.ok ? response.json() : null).then(body => { if (body?.data?.counts) setQuoteCounts(body.data.counts) })
      .catch(() => {})
    return () => request.abort()
  }, [orderRoutes, path])
  // Delete customer data uses the PostgreSQL records and is for Super Admins only; the server also needs a recent sign-in.
  const routes = navigation.filter(item => (persistent || !['Delete customer data'].includes(item.name)) &&
    (orderRoutes || !['Payment review', 'Coupons'].includes(item.name)) &&
    (administratorManagement || !['Super Admin Management', 'Delete customer data'].includes(item.name)) &&
    // The page does not know who the owner is, so every Super Admin sees the entry; the server answers 403 OWNER_REQUIRED to the others and the page says so.
    (item.name !== 'Database' || (persistent && administratorManagement)))
    .map(item => item.name === 'Payment review' ? { ...item, badge: { count: quoteCounts?.toRefund ?? 0, label: 'to refund' } } : item)
  const section = routes.find((item) => item.path === path)?.name
  const bundledCatalog = operating.catalogSource === 'bundled'
  const storefront = useStorefrontCatalog(bundledCatalog && (section === 'Overview' || section === 'Products'))
  const [catalog, setCatalog] = useState<CatalogProduct[]>([])
  const [archived, setArchived] = useState(false)
  const [catalogReload, setCatalogReload] = useState(0)
  const [catalogStatus, setCatalogStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  useEffect(() => {
    const controller = new AbortController()
    setCatalogStatus('loading')
    setCatalog([])
    fetchCatalog(controller.signal, persistent ? '/api/v1/admin/products' : undefined, archived).then(items => {
      setCatalog(items)
      setCatalogStatus('ready')
    }).catch(() => {
      if (!controller.signal.aborted) { console.error('Admin catalog could not be loaded.'); setCatalogStatus('failed') }
    })
    return () => controller.abort()
  }, [persistent, archived, catalogReload])
  const [categoryRows, setCategoryRows] = useState<CategoryRow[]>(() => (persistent ? [] : categories).map(item => ({ name: item.name, slug: item.name })))
  const [categoryNames, setCategoryNames] = useState<Record<string, string>>(() =>
    Object.fromEntries((persistent ? [] : categories).map(item => [item.name, item.name])),
  )
  const [categoryError, setCategoryError] = useState(false)
  useEffect(() => {
    if (!persistent) return
    setCategoryError(false)
    const pending = new AbortController()
    fetch('/api/v1/admin/categories', { signal: pending.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error('Categories unavailable')
      const { data } = await response.json()
      if (!pending.signal.aborted) {
        setCategoryRows(data)
        setCategoryNames(Object.fromEntries(data.map((item: { name: string }) => [item.name, item.name])))
      }
    }).catch(() => { if (!pending.signal.aborted) setCategoryError(true) })
    return () => pending.abort()
  }, [persistent, catalogReload])
  const [orders, setOrders] = useState<StoreOrder[]>([])
  const [orderStatus, setOrderStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [orderRefresh, setOrderRefresh] = useState(0)
  const [orderQuery, setOrderQuery] = useState('')
  const [orderFrom, setOrderFrom] = useState('')
  const [orderTo, setOrderTo] = useState('')
  const [orderCursor, setOrderCursor] = useState<string | null>(null)
  const [nextOrders, setNextOrders] = useState<string | null>(null)
  const [orderPayment, setOrderPayment] = useState('')
  const [orderStage, setOrderStage] = useState('')
  const [orderArchived, setOrderArchived] = useState(false)
  const [orderEdit, setOrderEdit] = useState<StoreOrder | null>(null)
  // Sent with the order list while WhatsApp is on.
  const [codesToday, setCodesToday] = useState<{ today: number; limit: number }>()
  const orderListParams = () => {
    const params = new URLSearchParams()
    if (persistent && section === ordersSection) {
      if (orderCursor) params.set('cursor', orderCursor)
      if (orderArchived) params.set('archived', '1')
      if (orderQuery.trim()) params.set('q', orderQuery.trim())
      if (orderFrom) params.set('from', orderFrom)
      if (orderTo) params.set('to', orderTo)
      if (orderPayment) params.set('state', orderPayment)
      if (stageFilterParam(orderStage)) params.set('stage', orderStage)
    }
    return params
  }
  useEffect(() => {
    if (section !== ordersSection && section !== 'Overview') return
    const controller = new AbortController()
    setOrderStatus('loading')
    const params = orderListParams()
    const timer = window.setTimeout(() => fetch('/api/v1/admin/orders?' + params, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error('Orders unavailable')
      const { data, nextCursor, whatsappCodes } = await response.json()
      if (!controller.signal.aborted) {
        setCodesToday(whatsappCodes)
        setNextOrders(nextCursor ?? null)
        setOrders(data)
        setOrderStatus('ready')
      }
    }).catch(() => {
      if (!controller.signal.aborted) { console.error('Admin orders could not be loaded.'); setOrderStatus('failed') }
    }), persistent ? 200 : 0)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [section, orderRefresh, persistent, orderCursor, orderQuery, orderFrom, orderTo, orderPayment, orderStage, orderArchived])
  // A payment or a delivery charge waited for, or an e-mail waiting to go: the list is read again, quietly, so it shows by itself. No "Loading", nothing moves.
  const charging = persistent && section === ordersSection && !orderArchived && orderStatus === 'ready' && waitingForCharge(orders).size > 0
  const shownOrders = useRef(orders)
  shownOrders.current = orders
  useEffect(() => {
    if (!charging) return
    const controller = new AbortController()
    const stop = watchCharges(async () => {
      const waiting = waitingForCharge(shownOrders.current)
      const response = await fetch('/api/v1/admin/orders?' + orderListParams(), { signal: controller.signal, cache: 'no-store', headers: { 'X-SKS-Quiet': '1' } })
      if (response.ok) {
        const { data } = await response.json()
        if (!controller.signal.aborted) setOrders(items => mergeCharges(items, data, waiting))
      }
      return response.status
    })
    return () => { stop(); controller.abort() }
  }, [charging])
  const [inquiries, setInquiries] = useState<Inquiry[]>([])
  const [inquiryStatus, setInquiryStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [inquiryRefresh, setInquiryRefresh] = useState(0)
  const [inquiryPending, setInquiryPending] = useState('')
  const [enquiryArchived, setEnquiryArchived] = useState(false)
  const [enquiryCursor, setEnquiryCursor] = useState<string | null>(null)
  const [nextEnquiry, setNextEnquiry] = useState<string | null>(null)
  const [enquiryEdit, setEnquiryEdit] = useState<Inquiry | null | undefined>()
  useEffect(() => {
    if (section !== enquiriesSection && section !== 'Overview') return
    const controller = new AbortController()
    setInquiryStatus('loading')
    const params = new URLSearchParams()
    if (persistent && section === enquiriesSection) {
      if (enquiryArchived) params.set('archived', '1')
      if (enquiryCursor) params.set('cursor', enquiryCursor)
    }
    fetch('/api/v1/admin/inquiries?' + params, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error('Enquiries unavailable')
      const { data, nextCursor } = await response.json()
      if (!controller.signal.aborted) {
        setInquiries(data)
        setNextEnquiry(nextCursor ?? null)
        setInquiryStatus('ready')
      }
    }).catch(() => { if (!controller.signal.aborted) { console.error('Admin enquiries could not be loaded.'); setInquiryStatus('failed') } })
    return () => controller.abort()
  }, [section, inquiryRefresh, persistent, enquiryArchived, enquiryCursor])
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [bestsellersOnly, setBestsellersOnly] = useState(false)
  const [productEdit, setProductEdit] = useState<CatalogProduct | null | undefined>()
  // undefined: closed; null: adding. The row stays the one opened, even after a rename reloads the list.
  const [categoryEdit, setCategoryEdit] = useState<CategoryRow | null>()
  const [categoryDelete, setCategoryDelete] = useState<CategoryRow>()
  const addCategoryButton = useRef<HTMLButtonElement>(null)
  const [refocusAddCategory, setRefocusAddCategory] = useState(false)
  // After a delete the row and its button are gone, so focus goes to Add category (after the dialog hands it back).
  useEffect(() => { if (refocusAddCategory) { addCategoryButton.current?.focus(); setRefocusAddCategory(false) } }, [refocusAddCategory])
  const [notice, setNotice] = useState('')
  const [removing, setRemoving] = useState(false)
  async function removeRecords(kind: 'orders' | 'inquiries', id?: string) {
    if (removing || inquiryPending) return
    const isOrder = kind === 'orders'
    const label = isOrder ? 'order' : 'enquiry'
    const confirmMessage = id ? `Remove this ${label} from the admin list?`
      : isOrder ? 'Remove all orders from the admin list? Order and payment history will be retained.'
        : 'Remove all enquiries from the admin inbox? This includes every status.'
    if (!window.confirm(confirmMessage)) return
    setRemoving(true)

    setNotice('')
    try {
      const response = await fetch('/api/v1/admin/' + kind + (id ? '/' + encodeURIComponent(id) : ''), {
        method: 'DELETE',
        headers: { ...adminMutationHeaders(csrfToken), ...(!id && { 'X-Admin-Confirm': 'archive-all' }) },
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || typeof payload?.data?.archived !== 'number') {
        throw new Error(payload?.error?.message ?? 'Removal could not be confirmed.')
      }
      const count = payload.data.archived
      const plural = isOrder ? 'orders' : 'enquiries'
      setNotice(count ? `${count} ${count === 1 ? label : plural} removed.` : `No active ${plural} were removed.`)
      if (isOrder) {
        setOrders(items => id ? items.filter(item => item.reference !== id) : [])
        setOrderCursor(null)
        setOrderRefresh(value => value + 1)
      } else {
        setInquiries(items => id ? items.filter(item => item.id !== id) : [])
        setEnquiryCursor(null)
        setInquiryRefresh(value => value + 1)
      }
    } catch { console.error('Admin record removal could not be confirmed.') }
    finally { setRemoving(false) }
  }
  async function restoreRecord(kind: 'orders' | 'inquiries', id: string) {
    if (removing || inquiryPending) return
    setRemoving(true)
    try {
      const response = await fetch('/api/v1/admin/' + kind + '/' + id + '/restore', {
        method: 'POST', headers: adminMutationHeaders(csrfToken),
      })
      if (!response.ok) throw new Error()
      if (kind === 'orders') {
        setOrderCursor(null)
        setOrderRefresh(value => value + 1)
      } else {
        setEnquiryCursor(null)
        setInquiryRefresh(value => value + 1)
      }
      setNotice(kind === 'orders' ? 'Order restored.' : 'Enquiry restored.')
    } catch { setNotice('The record could not be restored. Try refreshing the list.') }
    finally { setRemoving(false) }
  }

  async function updateInquiry(id: string, status: string) {
    if (inquiryPending || removing) return
    setInquiryPending(id)
    setNotice('')

    try {
      const response = await fetch('/api/v1/admin/inquiries/' + id, { method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...adminMutationHeaders(csrfToken) }, body: JSON.stringify({ status }) })
      if (!response.ok) throw new Error('Enquiry status could not be saved.')
      const { data } = await response.json()
      if (data?.id !== id || data.status !== status) throw new Error('Enquiry update could not be confirmed.')
      setInquiries(items => items.map(item => item.id === id ? data : item))
      setNotice('Enquiry status saved.')
    } catch { console.error('Enquiry status could not be saved. Please try again.') }
    finally { setInquiryPending('') }
  }
  useEffect(() => {
    setProductEdit(undefined)
    setCategoryEdit(undefined)
    setCategoryDelete(undefined)
    setEnquiryEdit(undefined)
    setOrderEdit(null)
    setNotice('')

  }, [section])
  const visibleProducts = catalog.filter((product) =>
    (!category || category === product.category) && (!bestsellersOnly || product.bestSeller) && product.name.toLowerCase().includes(query.trim().toLowerCase()),
  )
  async function restoreProduct(id: number) {
    try {
      const response = await fetch('/api/v1/admin/products/' + id + '/restore', { method: 'POST', headers: adminMutationHeaders(csrfToken) })
      if (response.status !== 204) throw new Error('Product could not be restored.')
      setCatalog(items => items.filter(item => item.id !== id))
      setNotice('Product restored.' + shoppersSee)
      notifyCatalogChanged()
    } catch { setNotice('Product could not be restored.') }
  }
  const orderTerm = orderQuery.trim().toLowerCase()
  const filteredOrders = persistent ? orders : orders.filter(order => {
    const day = new Date(order.createdAt).toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' })
    const customer = order.quote?.customer
    return (!orderFrom || day >= orderFrom) && (!orderTo || day <= orderTo) &&
      [order.reference, order.providerPaymentId, order.providerOrderId, customer?.recipient, customer?.contact, customer?.receiverContact,
        customer?.email, customer?.city, order.quote?.pincode].some(value => value?.toLowerCase().includes(orderTerm))
  })
  const hasOrderFilters = section === ordersSection && Boolean(orderQuery.trim() || orderFrom || orderTo || orderPayment || orderStage)
  const codesLine = codesTodayLine(codesToday)
  const catalogEmpty = catalog.length ? 'No products match these filters.' : archived ? 'No archived products.' : 'The managed catalog has no products yet.'
  const checkoutStatus = operating.checkoutMode === 'disabled' ? 'Online checkout is disabled in this environment.'
    : operating.checkoutMode === 'razorpay_test' ? 'Razorpay Test Mode is enabled. Payments in this environment are not real sales.' : undefined
  // "Send: order is on the way" sits inside the delivery charge box, at one place in it whatever the status: an open question
  // and what was typed stay when the payment arrives.
  const orderCharge = (order: StoreOrder) => {
    const markSent = order.orderStatus === 'Paid' && <MarkSent csrfToken={csrfToken}
      order={{ ...order, recipient: chatName(order.quote?.customer), contact: order.quote?.customer?.contact }}
      // Changed in place: reading the list again would drop the card under a "Confirmed" filter, and the message with it.
      changed={sent => setOrders(items => items.map(item => item.reference === order.reference
        ? { ...item, ...(item.emails && mailSent(item, 'order_on_its_way')), ...sent, stage: item.sentAt ? item.stage : 'sent' } : item))} />
    return <>
      {courierPanelShows(order) && <AdminCourierCharge csrfToken={csrfToken}
        order={{ reference: order.reference, recipient: chatName(order.quote?.customer), contact: order.quote?.customer?.contact, deliveryChargeStatus: order.deliveryChargeStatus, deliveryChargePaise: order.deliveryChargePaise, deliveryLinkUrl: order.deliveryLinkUrl, deliveryPaidAt: order.deliveryPaidAt, emails: order.emails }}
        changed={update => setOrders(items => items.map(item => item.reference === order.reference ? { ...item, ...(item.emails && mailSent(item, 'delivery_charge')), ...update } : item))}>
        {markSent}
      </AdminCourierCharge>}
      {!courierPanelShows(order) && markSent}
    </>
  }
  const orderRows = (data: StoreOrder[]) => <>
    {orderStatus === 'loading' && <p role="status">Loading orders…</p>}
    {orderStatus === 'ready' && !data.length && <p className="ks-admin-empty">{hasOrderFilters || orders.length ? 'No orders match these filters.' : persistent ? section === ordersSection && orderArchived ? 'No archived orders.' : 'No orders have been recorded yet.' : 'No active verified orders.'}</p>}
    {/* A search by order number can match phones too: that order goes first. */}
    {[...data].sort((a, b) => Number(b.reference.startsWith(orderTerm)) - Number(a.reference.startsWith(orderTerm))).map(order => <article className="ks-admin-row ks-order-card" key={order.reference}>
      <div className="ks-order-main"><h3>{formatPrice(order.amountPaise / 100)}</h3>
        <p>{new Date(order.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</p>
        {order.quote && <><dl className="ks-admin-order-details">
          <dt>Recipient</dt><dd>{order.quote.customer?.recipient ?? 'Unavailable'}</dd>
          <dt>{order.quote.customer?.receiverContact ? 'Buyer’s phone number' : 'Phone number'}</dt>
          <dd>{order.quote.customer?.contact ?? 'Unavailable'}{order.quote.customer?.whatsappChecked && <> · WhatsApp number checked</>}</dd>
          {order.quote.customer?.receiverContact && <><dt>Receiver’s phone number</dt><dd>{order.quote.customer.receiverContact}</dd></>}
          {order.whatsapp !== undefined && <><dt>WhatsApp</dt><dd>{whatsAppLabel(order.whatsapp)}</dd></>}
          <dt>Email</dt><dd>{order.quote.customer?.email ?? 'Unavailable'}</dd>
          <dt>Delivery address</dt><dd>{order.quote.customer
            ? [order.quote.customer.street, order.quote.customer.city, order.quote.customer.state, order.quote.pincode, order.quote.customer.country ?? 'India'].join(', ')
            : 'PIN ' + order.quote.pincode}</dd>
          {order.quote.deliveryZoneName && <><dt>Delivery zone</dt><dd>{order.quote.deliveryZoneName}</dd></>}
          <dt>{order.quote.expectedFrom ? 'Dispatch date' : 'Delivery slot'}</dt><dd>{deliverySlotText(order.quote.slot)}</dd>
          {order.quote.expectedFrom && order.quote.expectedTo && <><dt>Expected delivery</dt><dd>{arrivalWindow(order.quote.expectedFrom, order.quote.expectedTo)}</dd></>}
          <dt>Items subtotal</dt><dd>{formatPrice(order.quote.subtotalPaise / 100)}</dd>
          {orderCoupon(order).coupon && <><dt>Coupon {orderCoupon(order).coupon!.code} ({orderCoupon(order).coupon!.percentOff}% off sweets)</dt><dd>−{formatPrice(orderCoupon(order).discountPaise / 100)}</dd></>}
          <dt>Delivery fee</dt><dd>{formatPrice(order.quote.deliveryPaise / 100)}</dd>
          {order.quote.customer?.giftMessage !== undefined && <><dt>Gift message</dt><dd>{order.quote.customer.giftMessage || 'Gift packaging requested'}</dd></>}
          {order.providerOrderId && <><dt>Razorpay order</dt><dd>{order.providerOrderId}</dd></>}
          {order.providerPaymentId && <><dt>Razorpay payment</dt><dd>{order.providerPaymentId}</dd></>}
        </dl><ul>{order.quote.lines.map(line => <li key={line.sku}>{line.quantity} × {line.name} ({line.weight}) · {formatPrice(line.totalPaise / 100)}</li>)}</ul></>}
        <OrderShareLine share={order.couponShare} />
        <AdminOrderMeta order={order} part="reference" />
      </div><div className="ks-order-side">
        <AdminOrderMeta order={order} part="status" />
        {orderRoutes && persistent && section === ordersSection && !orderArchived && <AdminOrderSteps order={order} />}
        {orderRoutes && persistent && section === ordersSection && !orderArchived && orderCharge(order)}
        {orderRoutes && persistent && section === ordersSection && !orderArchived && <ConfirmDelivery order={order} csrfToken={csrfToken}
          changed={update => setOrders(items => items.map(item => item.reference === order.reference ? { ...item, ...update } : item))} />}
        <AdminOrderChecks order={order} csrfToken={csrfToken} canAct={Boolean(orderRoutes && persistent && section === ordersSection && !orderArchived)}
          queued={mail => setOrders(items => items.map(item => item.reference === order.reference ? { ...item, ...mailSent(item, mail) } : item))} />
        {orderRoutes && persistent && section === ordersSection && !orderArchived && <AdminWhatsAppPanel order={{ ...order, recipient: chatName(order.quote?.customer), contact: order.quote?.customer?.contact }} csrfToken={csrfToken} refresh={() => setOrderRefresh(value => value + 1)} />}
        {orderRoutes && persistent && section === ordersSection && !orderArchived && order.orderStatus === 'Paid' && <ConfirmedLink
          order={{ ...order, totalPaise: order.amountPaise, recipient: chatName(order.quote?.customer), contact: order.quote?.customer?.contact }} />}
        {orderRoutes && persistent && section === ordersSection && !orderArchived && order.orderStatus === 'Paid' && order.refunds && <AdminCancelRefund csrfToken={csrfToken}
          order={{ ...order, totalPaise: order.amountPaise, recipient: chatName(order.quote?.customer), contact: order.quote?.customer?.contact }}
          changed={() => setOrderRefresh(value => value + 1)} />}
        <CourierRefund order={order} csrfToken={csrfToken}
          done={(courierRefundedAt, courierRefundId) => setOrders(items => items.map(item => item.reference === order.reference
            ? { ...item, courierRefundDue: false, courierRefundFailed: false, courierRefundedAt, courierRefundId: courierRefundId ?? item.courierRefundId } : item))} />
        {order.adminNote && <p><strong>Internal note</strong> {order.adminNote}</p>}
        <div className="ks-admin-record-actions">
        {persistent && section === ordersSection && !orderArchived && <button className="ks-admin-edit" type="button"
          disabled={removing || orderStatus !== 'ready'} onClick={() => setOrderEdit(order)}>Edit note</button>}
        {section === ordersSection && (orderArchived
          ? <button className="ks-admin-edit" type="button" disabled={removing || orderStatus !== 'ready'}
            onClick={() => void restoreRecord('orders', order.reference)}>Restore</button>
          : <button className="ks-admin-edit ks-admin-remove" type="button" disabled={removing || orderStatus !== 'ready'}
            aria-label={`Archive order ${order.reference}`} onClick={() => void removeRecords('orders', order.reference)}>Archive</button>)}
        </div>
      </div>
    </article>)}
  </>
  const categoryName = (row: CategoryRow) => categoryNames[row.name] ?? row.name
  const categorySaved = (name: string, done: boolean) => {
    const opened = categoryEdit
    if (!persistent) {
      if (opened) setCategoryNames(old => ({ ...old, [opened.name]: name }))
      setCategoryEdit(undefined)
      setNotice('Category updated in this preview.')
      return
    }
    if (opened && category === opened.name) setCategory(name)
    setCatalogReload(value => value + 1)
    notifyCatalogChanged()
    if (done) { setCategoryEdit(undefined); setNotice('Category saved.' + shoppersSee) }
  }
  const categoryDeleted = (row: CategoryRow) => {
    if (category === row.name) setCategory('')
    setCategoryDelete(undefined)
    setRefocusAddCategory(true)
    setCatalogReload(value => value + 1)
    notifyCatalogChanged()
    setNotice('Category deleted.' + shoppersSee)
  }
  return <GlassyDashboard routes={routes} currentPath={path} title={section === 'Overview' ? 'Store overview' : section ?? 'Page unavailable'}
    onSignOut={signOut} busy={busy} photoUrl={photoUrl} workspaceLabel={persistent ? 'Shop database' : 'Local preview'}>
      <p className="ks-admin-status" role="status">{notice}</p>
      {section === 'Overview' && postgresCheckoutEnabled && <PaymentReview csrfToken={csrfToken} />}
      {section === 'Overview' && <AdminHome orders={orders} orderStatus={orderStatus} inquiries={inquiries} inquiryStatus={inquiryStatus}
        counts={quoteCounts} persistent={persistent} products={persistent ? catalogStatus === 'ready' ? catalog : null : bundledCatalog ? storefront.products ?? null : null}
        checkoutTest={operating.checkoutMode === 'razorpay_test'}
        notice={checkoutStatus ? <p className="ah-pay-note" role="note"><b>Checkout and payments:</b> {checkoutStatus} <Link to={adminPath + '/orders'}>View orders <ArrowRight size={14} aria-hidden="true" /></Link></p> : undefined} />}
      {section === 'Analytics' && <AdminAnalytics persistent={persistent} />}
      {section === 'Database' && <AdminDatabase links={new Set(routes.map(item => item.path.slice(adminPath.length)))} />}
      {section === 'Super Admin Management' && <SuperAdminManagement csrfToken={csrfToken} signOut={signOut} />}
      {section === 'Delete customer data' && persistent && <CustomerErasureAdmin csrfToken={csrfToken} signOut={signOut} />}
      {section === 'Coupons' && orderRoutes && <TestShop.Provider value={operating.checkoutMode === 'razorpay_test'}><CouponsAdmin csrfToken={csrfToken} /></TestShop.Provider>}
      {section === 'Payment review' && orderRoutes && <section className="ks-admin-panel"><PaymentReview csrfToken={csrfToken} /></section>}
      {section === 'Audit log' && <AdminAudit />}
      {section === 'Offers' && <><SpecialOffersAdmin csrfToken={csrfToken} /><AnnouncementsAdmin csrfToken={csrfToken} /></>}
      {section === 'Products' && <section className="ks-admin-panel">
        <div className="ks-admin-panel-title"><h2>{persistent ? 'Managed catalog' : 'Storefront catalog'}</h2>{!archived && <button className="ks-admin-primary" type="button" disabled={persistent && !categoryRows.length} onClick={() => setProductEdit(null)}>Add product</button>}</div>
        {operating.catalogSource === 'bundled' && <p className="ks-admin-note">The public storefront uses its bundled catalog. Changes here take effect on the storefront after the PostgreSQL catalog switch.</p>}
        {persistent && catalogStatus === 'ready' && !categoryRows.length && !categoryError && <p>Create a category before adding products. <button type="button" className="ks-admin-edit" onClick={() => setCategoryEdit(null)}>Add category</button></p>}
        <AdminFilters at={0} active={Number(Boolean(category)) + Number(bestsellersOnly) + Number(persistent && archived)}
          lead={<label>Find a product<span className="ks-admin-search"><Search size={16} /><input className="ks-control" name="product-search" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name" /></span></label>}>
          <label>Category<select className="ks-control" name="product-category-filter" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">All categories</option>{categoryRows.map((c) => <option key={c.name} value={c.name}>{categoryNames[c.name]}</option>)}</select></label>
          <label className="ks-admin-checkbox"><input name="bestsellers-only" type="checkbox" checked={bestsellersOnly} onChange={event => setBestsellersOnly(event.target.checked)} /> Bestsellers only</label>
          {persistent && <label className="ks-admin-checkbox"><input type="checkbox" checked={archived} onChange={event => setArchived(event.target.checked)} /> Archived products</label>}
        </AdminFilters>
        {visibleProducts.map((p) => <AdminProductRow key={p.id} product={p} categoryName={categoryNames[p.category]} canSetStock={persistent} archived={persistent && archived} csrfToken={csrfToken}
          edit={() => setProductEdit(p)} restore={() => void restoreProduct(p.id)} />)}
        {catalogStatus === 'failed' && <button type="button" className="ks-admin-edit" onClick={() => setCatalogReload(value => value + 1)}>Retry catalog</button>}
        {catalogStatus === 'loading' && <p role="status">Loading catalog…</p>}
        {catalogStatus === 'ready' && !visibleProducts.length && <p className="ks-admin-empty">{catalogEmpty}</p>}
      </section>}
      {section === 'Products' && bundledCatalog && <StorefrontCatalogPreview {...storefront} />}
      {section === 'Categories' && <section className="ks-admin-panel"><div className="ks-admin-panel-title"><h2>Catalog categories</h2><div className="ks-admin-record-actions"><span>{categoryRows.length} categories</span>
          {persistent && <button type="button" className="ks-admin-primary" ref={addCategoryButton} onClick={() => setCategoryEdit(null)}>Add category</button>}</div></div>
        {categoryError && <p role="status">Categories are unavailable.</p>}
        {categoryRows.map(c => <article key={c.slug} className="ks-admin-row ks-admin-category-row">
          {persistent && c.image && <img className="ks-admin-category-photo" src={categoryPicture(c.image)} alt="" />}
          <div><h3>{categoryName(c)}</h3><p>{catalog.filter((p) => p.category === c.name).length} products</p></div>
          <div className="ks-admin-row-actions">
            <button className="ks-admin-edit" onClick={() => setCategoryEdit(c)} aria-label={`Edit ${categoryName(c)}`}><Pencil size={14} /> Edit</button>
            {persistent && <button className="ks-admin-edit" onClick={() => setCategoryDelete(c)} aria-label={`Delete ${categoryName(c)}`}><Trash2 size={14} /> Delete</button>}
          </div>
        </article>)}
      </section>}
      {persistent && section === ordersSection && <AdminOrderAlert csrfToken={csrfToken} />}
      {section === ordersSection && <section className="ks-admin-panel">
        <div className="ks-admin-panel-title"><h2 className="sr-only">{persistent ? 'Order history' : 'Verified orders'}</h2><div className="ks-admin-record-actions">
          <button type="button" className="ks-admin-edit" disabled={removing} onClick={() => setOrderRefresh(value => value + 1)}>Refresh</button>
          <button type="button" className="ks-admin-edit ks-admin-remove" disabled={removing || orderArchived || orderStatus !== 'ready' || !orders.length}
            onClick={() => void removeRecords('orders')}>Archive all orders</button>
        </div></div>
        {checkoutStatus && <p className="ks-admin-note">{checkoutStatus}</p>}
        <AdminFilters at={persistent ? 1 : 0} active={Number(orderArchived) + Number(Boolean(orderFrom)) + Number(Boolean(orderTo)) + Number(Boolean(orderPayment)) + Number(Boolean(orderStage))}
          lead={<label>Search orders<input className="ks-control" name="order-search" type="search" value={orderQuery} onChange={event => { setOrderCursor(null); setOrderQuery(event.target.value) }} placeholder="Reference, customer or PIN" /></label>}>
          {persistent && <label className="ks-admin-checkbox"><input type="checkbox" checked={orderArchived} disabled={removing}
            onChange={event => { setOrderCursor(null); setOrderArchived(event.target.checked) }} /> Archived orders</label>}
          <label>From (IST)<input className="ks-control" name="order-from" type="date" value={orderFrom} max={orderTo || undefined} onChange={event => { setOrderCursor(null); setOrderFrom(event.target.value) }} /></label>
          <label>To (IST)<input className="ks-control" name="order-to" type="date" value={orderTo} min={orderFrom || undefined} onChange={event => { setOrderCursor(null); setOrderTo(event.target.value) }} /></label>
          {persistent && <label>Payment status<select className="ks-control" value={orderPayment} onChange={event => { setOrderCursor(null); setOrderPayment(event.target.value) }}>
            <option value="">All statuses</option><option value="UNPAID">Unpaid</option><option value="PAID">Paid</option><option value="PAYMENT_REVIEW">Review</option>
          </select></label>}
          {persistent && <label>Order stage<select className="ks-control" name="order-stage" value={orderStage} onChange={event => { setOrderCursor(null); setOrderStage(event.target.value) }}>
            {adminStageOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select></label>}
          <button type="button" className="ks-admin-edit" onClick={() => { setOrderCursor(null); setOrderPayment(''); setOrderStage(''); setOrderQuery(''); setOrderFrom(''); setOrderTo(''); setOrderArchived(false) }}>Clear filters</button>
        </AdminFilters>
        {orderStatus === 'failed' && <p role="status">Orders are unavailable.</p>}
        {codesLine && <p className={codesLine.warn ? 'ks-admin-codes-warn' : 'ks-admin-note'}>{codesLine.text}</p>}
        {orderRows(filteredOrders)}
        {persistent && orderCursor && <button className="ks-admin-edit" onClick={() => setOrderCursor(null)}>First page</button>}
        {persistent && nextOrders && <button className="ks-admin-edit" onClick={() => setOrderCursor(nextOrders)}>Next page</button>}
      </section>}
      {section === enquiriesSection && <section className="ks-admin-panel">
        <div className="ks-admin-panel-title"><h2>Customer enquiries</h2><div className="ks-admin-record-actions">
          {persistent && !enquiryArchived && <button className="ks-admin-primary" type="button" disabled={removing || Boolean(inquiryPending)} onClick={() => setEnquiryEdit(null)}>Add enquiry</button>}
          <button type="button" className="ks-admin-edit" disabled={removing || Boolean(inquiryPending)} onClick={() => setInquiryRefresh(value => value + 1)}>Refresh</button>
          <button type="button" className="ks-admin-edit ks-admin-remove" disabled={removing || Boolean(inquiryPending) || enquiryArchived || inquiryStatus !== 'ready' || !inquiries.length}
            onClick={() => void removeRecords('inquiries')}>Archive all enquiries</button>
        </div></div>
        <Queue openOrder={persistent && orderRoutes ? number => {
          setOrderCursor(null); setOrderArchived(false); setOrderFrom(''); setOrderTo(''); setOrderPayment(''); setOrderStage(''); setOrderQuery(number)
          navigate(adminPath + '/orders')
        } : undefined} notice={inquiryStatus === 'failed' ? <p className="ks-admin-note" role="status">Enquiries are unavailable.</p> : inquiryStatus === 'loading' ? <p className="ks-admin-note" role="status">Loading enquiries…</p> : undefined}
          extra={persistent ? <label className="ks-admin-checkbox"><input type="checkbox" checked={enquiryArchived} disabled={removing || Boolean(inquiryPending)}
            onChange={event => { setEnquiryCursor(null); setEnquiryArchived(event.target.checked) }} /> Archived enquiries</label> : undefined} items={inquiryStatus === 'ready' ? inquiries : []} stages={inquiryStages} update={updateInquiry}
          remove={id => void removeRecords('inquiries', id)} restore={id => void restoreRecord('inquiries', id)}
          archived={enquiryArchived} edit={persistent ? setEnquiryEdit : undefined} pending={removing || Boolean(inquiryPending)} />
        {inquiryStatus === 'ready' && persistent && <div className="ks-admin-tools">
          {enquiryCursor && <button type="button" className="ks-admin-edit" onClick={() => setEnquiryCursor(null)}>First page</button>}
          {nextEnquiry && <button type="button" className="ks-admin-edit" onClick={() => setEnquiryCursor(nextEnquiry)}>Next page</button>}
        </div>}
      </section>}
      {!section && <Link className="ks-admin-edit" to={adminPath}>Return to overview</Link>}
    {productEdit !== undefined && <ProductEditor csrfToken={csrfToken} product={productEdit} names={categoryNames} close={() => setProductEdit(undefined)} remove={(id) => {
      setCatalog(items => items.filter(item => item.id !== id))
      setProductEdit(undefined)
      setNotice('Product archived.' + shoppersSee)
    }} save={(next, media) => {
      setCatalog(items => productEdit ? items.map(item => item.id === next.id ? next : item) : [...items, next])
      setProductEdit(undefined)
      setNotice((media ? media + ' uploaded. Product saved.' : productEdit ? 'Product saved.' : 'Product added.') + shoppersSee)
    }} />}
    {orderEdit && <OrderNoteEditor order={orderEdit} csrfToken={csrfToken} close={() => setOrderEdit(null)}
      save={note => {
        setOrders(items => items.map(item => item.reference === orderEdit.reference ? { ...item, adminNote: note } : item))
        setOrderEdit(null)
        setNotice('Order note saved.')
      }} />}
    {enquiryEdit !== undefined && <EnquiryEditor item={enquiryEdit} csrfToken={csrfToken} close={() => setEnquiryEdit(undefined)}
      save={() => {
        setEnquiryEdit(undefined)
        setEnquiryCursor(null)
        setInquiryRefresh(value => value + 1)
        setNotice('Enquiry saved.')
      }} />}
    {categoryEdit !== undefined && <CategoryEditor row={categoryEdit && { ...categoryEdit, name: categoryName(categoryEdit) }} persistent={persistent}
      csrfToken={csrfToken} close={() => setCategoryEdit(undefined)} saved={categorySaved}
      taken={name => Object.entries(categoryNames).some(([id, value]) => id !== categoryEdit?.name && value.toLowerCase() === name.toLowerCase())} />}
    {categoryDelete && <CategoryDelete row={{ ...categoryDelete, name: categoryName(categoryDelete) }} csrfToken={csrfToken}
      close={() => setCategoryDelete(undefined)} deleted={() => categoryDeleted(categoryDelete)} />}
  </GlassyDashboard>
}
