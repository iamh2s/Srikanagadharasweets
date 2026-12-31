import { hashAnchorId } from '../data/hashAnchor'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { ArrowRight, Copy, Mail, MapPin, Phone } from 'lucide-react'
import { legalLine, phoneHoursText, storeAddress, storeContactEmail, storeEmail, storeEmailLink, storePhone, storePhoneHref } from '../data/storeContact'
import './InfoPage.css'
import { getSeoPage } from '../../shared/seo'
import { isCurrent, topics, type Topic } from '../../shared/supportTopics'
import { checkEnquiryContact, enquirySentText, inquiryInboxEnabled, sendInquiry } from '../data/inquiryClient'
import { reportFieldError } from '../data/formValidation'
import { digitsOnly, keepClean } from '../data/numberInput'
import { useInquiryCaptcha } from '../components/InquiryCaptcha'
import { LocationFields, placeAfterPick, submittedLocation, type LocationValues } from '../components/LocationFields'
import { PhoneField, isIndia, submittedPhone } from '../components/PhoneField'
import { Field, RequiredNote } from '../components/Field'
import { useSignedIn } from '../data/signedIn'
import { WhatsAppTick } from '../components/WhatsAppTick'
import { WhatsAppVerify } from '../components/WhatsAppVerify'
import { INDIA_ONLY_TEXT, VERIFY_LINE, checkEnquiryCode, knownEnquiryNumber, startEnquiryCode } from '../data/whatsappVerify'

// Both forms start in India, so the phone field opens with the fixed +91.
const startLocation: LocationValues = { country: 'India', state: '', city: '', pincode: '' }

const sentAt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })

// The customer's own copy of what was just sent (E-Commerce Rules, rule 4(5)). Only what they typed; on screen, never stored.
export const sentCopyText = (reference: string, message: string, at: Date) =>
  [`Sent on ${sentAt.format(at)} IST`, `Reference: ${reference}`, '', message].join('\n')

export function SentCopy({ text }: { text: string }) {
  const [status, setStatus] = useState('')
  const box = useRef<HTMLTextAreaElement>(null)
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('Copied.')
    } catch {
      box.current?.focus()
      box.current?.select()
      setStatus('Selected. Use your device’s copy command.')
    }
  }
  return <section className="ks-support-draft" aria-label="Copy of what you sent">
    <Field label="Your copy"><textarea ref={box} readOnly rows={6} value={text} /></Field>
    <button type="button" className="button button-outline" onClick={copy}><Copy size={16} aria-hidden="true" /> Copy</button>
    <span role="status">{status}</span>
  </section>
}

// A required message box with its character count as the hint.
function MessageField({ label, name, max, missing, initial = '' }: { label: string; name: string; max: number; missing?: string; initial?: string }) {
  const [length, setLength] = useState(initial.length)
  const box = useRef<HTMLTextAreaElement>(null)
  // Written once as the box's value, not its default, so the form's reset after sending still empties it.
  useEffect(() => { if (initial && box.current) box.current.value = initial }, [initial])
  // The count goes back to 0 when the form is cleared after sending.
  useEffect(() => {
    const form = box.current?.form, clear = () => setLength(0)
    form?.addEventListener('reset', clear)
    return () => form?.removeEventListener('reset', clear)
  }, [])
  return <Field label={label} hint={`${length} / ${max} characters`}>
    <textarea ref={box} name={name} rows={5} maxLength={max} required data-missing={missing} onInput={event => setLength(event.currentTarget.value.length)} />
  </Field>
}

// The code check behind a help form's WhatsApp box. phone: the 10 digits typed (India only, '' otherwise); wa: the box is ticked.
// A security token works once, so the form's widget is redrawn after every start and sending the form needs a fresh one.
function useEnquiryCode(captcha: ReturnType<typeof useInquiryCaptcha>, phone: string, wa: boolean) {
  const [verifiedPhone, setVerifiedPhone] = useState('')
  const id = useRef('')
  useEffect(() => { if (!wa) { setVerifiedPhone(''); id.current = '' } }, [wa])
  const verified = wa && verifiedPhone !== '' && verifiedPhone === phone
  const api = {
    known: knownEnquiryNumber,
    start: async (full: string) => {
      try { const result = await startEnquiryCode(full, captcha.token); id.current = result.verificationId ?? ''; return result } finally { captcha.reset() }
    },
    check: (full: string, entered: string) => checkEnquiryCode(id.current, full, entered),
  }
  const box = <WhatsAppVerify phone={phone} verified={verified} onVerified={() => setVerifiedPhone(phone)} api={api}
    canStart={captcha.ready} waitText="Tick the security check below, then send the code." />
  // A number already known has no id, and the form goes without one.
  return { verified, id: (verified && id.current) || undefined, box, clear: () => { setVerifiedPhone(''); id.current = '' } }
}

function EnquiryForm({ topic }: { topic: Topic }) {
  const isGift = topic.request === 'bulk' || topic.request === 'festival'

  const [draft, setDraft] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [sentCopy, setSentCopy] = useState('')
  const [sending, setSending] = useState(false)
  const [place, setPlace] = useState(startLocation)
  const [wa, setWa] = useState(false)
  const requestKey = useRef<string | null>(null)
  const draftField = useRef<HTMLTextAreaElement>(null)
  const statusLine = useRef<HTMLParagraphElement>(null)
  const captcha = useInquiryCaptcha()
  const signedIn = useSignedIn()
  const [phoneDigits, setPhoneDigits] = useState('')
  const code = useEnquiryCode(captcha, isIndia(place.country) ? phoneDigits : '', wa)

  async function copyDraft() {
    try {
      await navigator.clipboard.writeText(draft)
      setCopyStatus('Draft copied.')
    } catch {
      draftField.current?.focus()
      draftField.current?.select()
      setCopyStatus('Draft selected. Use your device’s copy command.')
    }
  }

  async function openDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    const name = String(values.get('name') ?? '').trim()
    const email = String(values.get('email') ?? '').trim()
    const details = String(values.get('details') ?? '').trim()
    if (!details) return reportFieldError(form, 'details', 'Enter the details of your enquiry')
    if (inquiryInboxEnabled && !checkEnquiryContact(form, name, email)) return
    const location = submittedLocation(values)
    const phone = submittedPhone(form)
    const whatsappOptIn = values.get('whatsapp-opt-in') === 'on'
    if (whatsappOptIn && !phone) return reportFieldError(form, 'phone', 'Enter your phone number to get WhatsApp updates')
    if (whatsappOptIn && !isIndia(place.country)) return reportFieldError(form, 'phone', INDIA_ONLY_TEXT)
    if (whatsappOptIn && !code.verified) return reportFieldError(form, 'phone', VERIFY_LINE)
    const body = [
      isGift && `Approximate quantity: ${values.get('quantity')}`,
      isGift && values.get('date') && `Preferred date: ${values.get('date')}`,
      values.get('reference') && `Order reference: ${values.get('reference')}`,
      details,
    ].filter(Boolean).join('\r\n')
    if (inquiryInboxEnabled) {
      if (sending || !captcha.ready) return
      setSending(true)
      setCopyStatus('')
      setSentCopy('')
      try {
        requestKey.current ??= crypto.randomUUID()
        const sent = await sendInquiry({ name, email, phone: phone || undefined,
          subject: topic.title, message: body, location, whatsappOptIn, whatsappVerification: whatsappOptIn ? code.id : undefined }, requestKey.current, captcha.token)
        setCopyStatus(enquirySentText(sent.reference, sent.whatsappQueued, sent.emailQueued))
        setSentCopy(sentCopyText(sent.reference, body, new Date()))
        requestKey.current = null
        form.reset()
        setPlace(startLocation)
        setWa(false)
        setPhoneDigits('')
        code.clear()
      } catch (error) {
        // The server no longer holds the proof (30 minutes, or another request id): ask for a new code, keep the rest of the form.
        if ((error as { code?: string }).code === 'WHATSAPP_NOT_VERIFIED') code.clear()
        setCopyStatus(error instanceof Error ? error.message : 'The enquiry could not be sent.') }
      // The button was disabled while sending; focus moves to the result, so it is read and the place is kept.
      finally { captcha.reset(); setSending(false); requestAnimationFrame(() => statusLine.current?.focus()) }
      return
    }
    const subject = topic.title + ' — Sri Kanagadhara Sweets'
    const draftBody = [body, phone, [location.city, location.state, location.pincode, location.country].filter(Boolean).join(', ')]
      .filter(Boolean).join('\r\n')
    if (storeContactEmail) {
      window.location.href = storeEmailLink(subject, draftBody)
    } else {
      setDraft([subject, '', draftBody].join('\r\n'))
      setCopyStatus('')
    }
  }

  return (
    <div data-clarity-mask="True"><form className="ks-support-form ks-form" onSubmit={openDraft} onChange={() => { setDraft(''); setCopyStatus(''); setSentCopy(''); requestKey.current = null }}>
      <RequiredNote />
      <EnquiryMailLine on={captcha.email} signedIn={signedIn} />
      <fieldset disabled={sending}>
        <fieldset>
          <legend>Your details</legend>
          {inquiryInboxEnabled && <div className="ks-form-pair">
            <Field label="Name"><input name="name" maxLength={100} autoComplete="name" required /></Field>
            <Field label="Email"><input name="email" type="email" maxLength={254} autoComplete="email" required placeholder="name@example.com" /></Field>
          </div>}
          <PhoneField country={place.country} onCountry={country => setPlace(placeAfterPick(place, country))} required={inquiryInboxEnabled} value={phoneDigits} onChange={setPhoneDigits} />
          {inquiryInboxEnabled && captcha.whatsapp && <WhatsAppTick checked={wa} onChange={setWa} notIndia={!isIndia(place.country)} verify={code.box} />}
        </fieldset>
        <fieldset>
          <legend>Location</legend>
          <LocationFields value={place} change={setPlace} className="ks-form-pair" />
        </fieldset>
        <fieldset>
          <legend>Your message</legend>
          {isGift ? <div className="ks-form-pair">
            <Field label="Approximate quantity"><input name="quantity" required inputMode="numeric" pattern="[1-9][0-9]*" maxLength={20} autoComplete="off" data-error="Enter a whole number, 1 or more" onChange={keepClean(text => digitsOnly(text, 6))} /></Field>
            <Field label="Preferred date"><input name="date" type="date" /></Field>
          </div> : <Field label="Order reference"><input name="reference" maxLength={80} /></Field>}
          <MessageField label={isGift ? 'Products, pack sizes and delivery' : 'What happened'} name="details" max={1200}
            missing={isGift ? 'Enter the products, pack sizes and delivery you need' : 'Describe what happened'} />
        </fieldset>
        <p>{inquiryInboxEnabled ? 'We’ll use your email address to reply.' : storeContactEmail ? 'Review the draft in your email app before sending.' : 'Email enquiries are currently unavailable. Prepare a draft to copy and keep on your device.'}</p>
        {inquiryInboxEnabled && <div className="ks-info-captcha">{captcha.widget}</div>}
        <button className="button button-primary" type="submit" disabled={sending || !captcha.ready} aria-busy={sending}>{inquiryInboxEnabled ? (sending ? 'Sending…' : 'Send enquiry') : storeContactEmail ? 'Open email draft' : 'Prepare draft'}</button>
      </fieldset>
      {inquiryInboxEnabled && <p role="status" ref={statusLine} tabIndex={-1} className={copyStatus.startsWith('Thank you!') ? 'ks-form-status' : undefined}>{copyStatus}</p>}
    </form>
    {sentCopy && <SentCopy text={sentCopy} />}
    {draft && <section className="ks-support-draft" aria-label="Prepared enquiry">
      <p role="status">Draft ready. Your enquiry has not been sent.</p>
      <Field label="Your draft"><textarea name="support-draft" ref={draftField} readOnly rows={6} value={draft} /></Field>
      <button type="button" className="text-link" onClick={copyDraft}>Copy draft</button>
      <span role="status">{copyStatus}</span>
    </section>}</div>
  )
}

// Above the fields, so nothing typed is lost by going to sign in. The email goes only to the signed-in account.
export function EnquiryMailLine({ on, signedIn }: { on: boolean; signedIn: boolean | undefined }) {
  if (!on || signedIn === undefined) return null
  return <p className="ks-form-note">{signedIn ? 'We also email your request number to the address you signed in with.'
    : <>Want your request number by email too? <Link className="ks-mail-signin" to="/account">Sign in</Link> first.</>}</p>
}

// The short "Send us a message" form in the Contact us section: name, phone and message.
function ContactForm({ order }: { order: string }) {
  const [draft, setDraft] = useState<{ subject: string; body: string } | null>(null)
  const [status, setStatus] = useState('')
  const [sentCopy, setSentCopy] = useState('')
  const [sending, setSending] = useState(false)
  const [place, setPlace] = useState(startLocation)
  const [wa, setWa] = useState(false)
  const requestKey = useRef<string | null>(null)
  const preview = useRef<HTMLTextAreaElement>(null)
  const statusLine = useRef<HTMLParagraphElement>(null)
  const captcha = useInquiryCaptcha()
  const signedIn = useSignedIn()
  const [phoneDigits, setPhoneDigits] = useState('')
  const code = useEnquiryCode(captcha, isIndia(place.country) ? phoneDigits : '', wa)

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    const value = (name: string) => String(fields.get(name) ?? '').trim()
    const phone = submittedPhone(form)
    const whatsappOptIn = fields.get('whatsapp-opt-in') === 'on'

    if (!value('name')) return reportFieldError(form, 'name', 'Enter your name')
    if (!value('message')) return reportFieldError(form, 'message', 'Enter your message')
    if (whatsappOptIn && !phone) return reportFieldError(form, 'phone', 'Enter your phone number to get WhatsApp updates')
    if (whatsappOptIn && !isIndia(place.country)) return reportFieldError(form, 'phone', INDIA_ONLY_TEXT)
    if (whatsappOptIn && !code.verified) return reportFieldError(form, 'phone', VERIFY_LINE)

    if (inquiryInboxEnabled) {
      if (sending || !captcha.ready) return
      setSending(true)
      setStatus('')
      setSentCopy('')
      try {
        requestKey.current ??= crypto.randomUUID()
        const sent = await sendInquiry({ type: 'contact', name: value('name'), phone: phone || undefined,
          message: value('message'), whatsappOptIn, whatsappVerification: whatsappOptIn ? code.id : undefined }, requestKey.current, captcha.token)
        setStatus(enquirySentText(sent.reference, sent.whatsappQueued, sent.emailQueued))
        setSentCopy(sentCopyText(sent.reference, value('message'), new Date()))
        requestKey.current = null
        form.reset()
        setPlace(startLocation)
        setWa(false)
        setPhoneDigits('')
        code.clear()
      } catch (error) {
        if ((error as { code?: string }).code === 'WHATSAPP_NOT_VERIFIED') code.clear()
        setStatus(error instanceof Error ? error.message : 'The message could not be sent.')
      } finally { captcha.reset(); setSending(false); requestAnimationFrame(() => statusLine.current?.focus()) }
      return
    }

    setDraft({ subject: 'Contact us', body: [value('message'), [value('name'), phone].filter(Boolean).join(' · ')].join('\n\n') })
    setStatus('Your draft is ready. It has not been sent.')
  }

  async function copy() {
    if (!draft) return
    try {
      await navigator.clipboard.writeText(draft.subject + '\n\n' + draft.body)
      setStatus('Draft copied.')
    } catch {
      preview.current?.focus()
      preview.current?.select()
      setStatus('Draft selected. Use your device’s copy command.')
    }
  }

  return <div className="ks-info-message" data-clarity-mask="True">
    <form className="ks-support-form ks-form" onSubmit={prepare} onChange={() => { setDraft(null); setStatus(''); setSentCopy(''); requestKey.current = null }}>
      <RequiredNote />
      <EnquiryMailLine on={captcha.email} signedIn={signedIn} />
      <fieldset disabled={sending}>
        <fieldset>
          <legend>Your details</legend>
          <Field label="Name"><input name="name" autoComplete="name" maxLength={100} required /></Field>
          <PhoneField country={place.country} onCountry={country => setPlace(placeAfterPick(place, country))} required={inquiryInboxEnabled} value={phoneDigits} onChange={setPhoneDigits} />
          {inquiryInboxEnabled && captcha.whatsapp && <WhatsAppTick checked={wa} onChange={setWa} notIndia={!isIndia(place.country)} verify={code.box} />}
        </fieldset>
        <fieldset>
          <legend>Your message</legend>
          <MessageField label="Message" name="message" max={1500} initial={order ? `Please cancel my order ${order}.` : ''} />
        </fieldset>
        {inquiryInboxEnabled && <div className="ks-info-captcha">{captcha.widget}</div>}
        <button type="submit" className="button button-primary" disabled={sending || !captcha.ready} aria-busy={sending}>
          {inquiryInboxEnabled ? (sending ? 'Sending…' : 'Send message') : 'Prepare message'}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </fieldset>
    </form>
    <p className={status.startsWith('Thank you!') ? 'ks-info-status ks-form-status' : 'ks-info-status'} role="status" ref={statusLine} tabIndex={-1}>{status}</p>
    {sentCopy && <SentCopy text={sentCopy} />}
    {draft && <section className="ks-support-draft" aria-label="Message draft">
      <Field label="Message draft"><textarea readOnly ref={preview} value={draft.subject + '\n\n' + draft.body} rows={4} /></Field>
      <div className="ks-info-actions">
        {storeContactEmail && <a className="button button-primary" href={storeEmailLink(draft.subject, draft.body)}>
          Open email app <Mail size={16} aria-hidden="true" />
        </a>}
        <button type="button" className="text-link" onClick={copy}><Copy size={16} aria-hidden="true" /> Copy draft</button>
      </div>
    </section>}
  </div>
}

// Every info route opens this page; its form follows the route.
const formTopics: Record<string, string> = { 'bulk-enquiry': 'bulk-enquiry', 'festival-preorders': 'festival-preorders', grievance: 'grievance' }

// Contact and help on one page: the links, the topic's text and the shop details on the left, the form on the right.
export function InfoPage({ page }: { page: string }) {
  const formTopic = formTopics[page]
  const root = useRef<HTMLElement>(null)
  // "Send a message" on a paid order brings its number here (OrderCancelInfo); it goes into the message, never the address.
  const { state } = useLocation()
  const passed = (state as { order?: unknown } | null)?.order
  const order = typeof passed === 'string' && /^[0-9A-F]{8}$/.test(passed) ? passed : ''

  // Open at the route's section: scroll it under the header, then move focus to its heading.
  useEffect(() => {
    // Scroll a frame after this render is painted: scrolling in the same frame as new content counts as a layout shift.
    let frame = window.requestAnimationFrame(() => { frame = window.requestAnimationFrame(() => {
      // A link to an anchor in the page (such as /privacy#delete-your-data) opens at that anchor.
      const anchor = document.getElementById(hashAnchorId(window.location.hash))
      if (anchor && root.current?.contains(anchor)) {
        anchor.focus({ preventScroll: true })
        return anchor.scrollIntoView({ block: 'start', behavior: 'instant' })
      }
      const target = root.current?.querySelector<HTMLElement>(order ? '#info-form-title' : page === 'contact' ? '#info-contact-title' : `#info-${page}-title`)
      if (!target) return
      target.focus({ preventScroll: true })
      // Contact is the first section: open at the top, with the page heading and section links, when its heading fits there.
      if (page === 'contact' && target.getBoundingClientRect().bottom + window.scrollY <= window.innerHeight) window.scrollTo({ top: 0, behavior: 'instant' })
      else (target.closest('section') ?? target).scrollIntoView({ block: 'start', behavior: 'instant' })
    }) })
    return () => window.cancelAnimationFrame(frame)
  }, [page, order])

  const topic = topics[page]
  // People find these two pages by searching, so they open with the words Google shows. The short title stays the enquiry's subject.
  const heading = topic?.request === 'bulk' || topic?.request === 'festival' ? getSeoPage(page).heading : topic?.title
  const chips = [['contact', 'Contact'], ...Object.entries(topics).map(([route, topic]) => [route, topic.title])]

  return (
    <article className="ks-info" id="module-content" ref={root}>
      <header className="ks-info-head">
        <h1>Contact and help</h1>
      </header>
      <div className="ks-info-grid">
        <div className="ks-info-main">
        <nav aria-label="On this page" className="ks-info-chips">
          {chips.map(([route, label]) => <Link key={route} to={'/' + route} aria-current={route === page ? 'page' : undefined}>{label}</Link>)}
        </nav>
        {topic && <section className="ks-info-help" id={'info-' + page} aria-labelledby={'info-' + page + '-title'}>
          <h2 id={'info-' + page + '-title'} tabIndex={-1}>{heading}</h2>
          <p>{topic.intro}</p>
          {page === 'privacy' && <p><Link to="/cookies">Read the cookie policy</Link></p>}
          {page === 'shipping' && <p><Link to="/tamil-nadu-sweets-delivery">Sweets delivered all over Tamil Nadu and India</Link></p>}
          {topic.entries.filter(isCurrent).map(([heading, copy, id]) => <div key={heading}><h3 id={id} tabIndex={id ? -1 : undefined}>{heading}</h3><p>{copy}</p></div>)}
          {page === 'cookies' && <p><button type="button" className="button button-primary"
            onClick={() => window.dispatchEvent(new Event('sks-cookie-settings'))}>Change cookie settings</button></p>}
        </section>}
        <section className="ks-info-contact" aria-labelledby="info-contact-title">
          <h2 id="info-contact-title" tabIndex={-1}>Contact us</h2>
          <p>Have a question about an order, a gift box or a bulk order? Send us a message or call the shop.</p>
          <ul className="ks-info-details">
            <li><MapPin size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Business address</b><address>{storeAddress}</address><span className="ks-info-legal">{legalLine}</span></span></li>
            <li><Phone size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>{phoneHoursText}</b><a href={storePhoneHref}>{storePhone}</a></span></li>
            <li><Mail size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Email us</b><a href={`mailto:${storeEmail}`}>{storeEmail}</a>{storeContactEmail !== storeEmail && <a href={storeEmailLink('Shop enquiry')}>{storeContactEmail}</a>}</span></li>
            <li><ArrowRight size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Placed an order?</b><Link to="/track-order">Track an order</Link></span></li>
          </ul>
        </section>
        </div>

        <section className="ks-info-form" aria-labelledby="info-form-title" data-clarity-mask="True">
          <h2 id="info-form-title" tabIndex={-1}>{formTopic ? 'Write to us' : 'Send us a message'}</h2>
          {formTopic ? <>
            <p className="ks-info-form-topic">About: <b>{topics[formTopic].title}</b></p>
            <EnquiryForm key={formTopic} topic={topics[formTopic]} />
          </> : <ContactForm order={order} />}
        </section>
      </div>
    </article>
  )
}
