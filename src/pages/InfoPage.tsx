import { hashAnchorId } from '../data/hashAnchor'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, Clock3, Copy, Mail, MapPin, Phone } from 'lucide-react'
import { storeAddress, storeContactEmail, storeEmail, storeEmailLink, storePhone, storePhoneHref } from '../data/storeContact'
import './InfoPage.css'
import { topics, type Topic } from '../../shared/supportTopics'
import { checkEnquiryContact, inquiryInboxEnabled, sendInquiry } from '../data/inquiryClient'
import { reportFieldError } from '../data/formValidation'
import { digitsOnly, keepClean } from '../data/numberInput'
import { useInquiryCaptcha } from '../components/InquiryCaptcha'
import { LocationFields, placeAfterPick, submittedLocation, type LocationValues } from '../components/LocationFields'
import { PhoneField, submittedPhone } from '../components/PhoneField'
import { Field, RequiredNote } from '../components/Field'

// Both forms start in India, so the phone field opens with the fixed +91.
const startLocation: LocationValues = { country: 'India', state: '', city: '', pincode: '' }

// A required message box with its character count as the hint.
function MessageField({ label, name, max, missing }: { label: string; name: string; max: number; missing?: string }) {
  const [length, setLength] = useState(0)
  const box = useRef<HTMLTextAreaElement>(null)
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

function EnquiryForm({ topic }: { topic: Topic }) {
  const isGift = topic.request === 'bulk' || topic.request === 'festival'

  const [draft, setDraft] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [sending, setSending] = useState(false)
  const [place, setPlace] = useState(startLocation)
  const requestKey = useRef<string | null>(null)
  const draftField = useRef<HTMLTextAreaElement>(null)
  const statusLine = useRef<HTMLParagraphElement>(null)
  const captcha = useInquiryCaptcha()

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
      try {
        requestKey.current ??= crypto.randomUUID()
        const reference = await sendInquiry({ name, email, phone: phone || undefined,
          subject: topic.title, message: body, location }, requestKey.current, captcha.token)
        setCopyStatus('Enquiry sent. Reference ' + reference)
        requestKey.current = null
        form.reset()
        setPlace(startLocation)
      } catch (error) { setCopyStatus(error instanceof Error ? error.message : 'The enquiry could not be sent.') }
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
    <div data-clarity-mask="True"><form className="ks-support-form ks-form" onSubmit={openDraft} onChange={() => { setDraft(''); setCopyStatus(''); requestKey.current = null }}>
      <RequiredNote />
      <fieldset disabled={sending}>
        <fieldset>
          <legend>Your details</legend>
          {inquiryInboxEnabled && <div className="ks-form-pair">
            <Field label="Name"><input name="name" maxLength={100} autoComplete="name" required /></Field>
            <Field label="Email"><input name="email" type="email" maxLength={254} autoComplete="email" required placeholder="name@example.com" /></Field>
          </div>}
          <PhoneField country={place.country} onCountry={country => setPlace(placeAfterPick(place, country))} required={inquiryInboxEnabled} />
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
      {inquiryInboxEnabled && <p role="status" ref={statusLine} tabIndex={-1} className={copyStatus.startsWith('Enquiry sent') ? 'ks-form-status' : undefined}>{copyStatus}</p>}
    </form>
    {draft && <section className="ks-support-draft" aria-label="Prepared enquiry">
      <p role="status">Draft ready. Your enquiry has not been sent.</p>
      <Field label="Your draft"><textarea name="support-draft" ref={draftField} readOnly rows={6} value={draft} /></Field>
      <button type="button" className="text-link" onClick={copyDraft}>Copy draft</button>
      <span role="status">{copyStatus}</span>
    </section>}</div>
  )
}

// The general enquiry form that was on the Contact page; same fields and payload.
function GeneralForm() {
  const [draft, setDraft] = useState<{ subject: string; body: string } | null>(null)
  const [status, setStatus] = useState('')
  const [sending, setSending] = useState(false)
  const [place, setPlace] = useState(startLocation)
  const requestKey = useRef<string | null>(null)
  const preview = useRef<HTMLTextAreaElement>(null)
  const statusLine = useRef<HTMLParagraphElement>(null)
  const captcha = useInquiryCaptcha()

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    const location = submittedLocation(fields)
    const value = (name: string) => String(fields.get(name) ?? '').trim()
    const phone = submittedPhone(form)

    if (!value('message')) return reportFieldError(form, 'message', 'Enter your message')
    if ((inquiryInboxEnabled || storeContactEmail) && !checkEnquiryContact(form, value('name'), value('email'))) return

    if (inquiryInboxEnabled) {
      if (sending || !captcha.ready) return
      setSending(true)
      setStatus('')
      try {
        requestKey.current ??= crypto.randomUUID()
        const reference = await sendInquiry({ name: value('name'), email: value('email'),
          phone: phone || undefined,
          subject: value('topic'), message: value('message'), location }, requestKey.current, captcha.token)
        setStatus('Enquiry sent. Reference ' + reference)
        requestKey.current = null
        form.reset()
        setPlace(startLocation)
      } catch (error) {
        setStatus(error instanceof Error ? error.message : 'The enquiry could not be sent.')
      } finally { captcha.reset(); setSending(false); requestAnimationFrame(() => statusLine.current?.focus()) }
      return
    }

    const contact = [value('name'), value('email'), phone].filter(Boolean).join(' · ')
    setDraft({
      subject: value('topic'),
      body: [value('message'), contact,
        [location.city, location.state, location.pincode, location.country].filter(Boolean).join(', ')]
        .filter(Boolean).join('\n\n'),
    })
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

  return <>
    <p>{inquiryInboxEnabled ? 'Send an enquiry and keep its reference for follow-up.' : storeContactEmail
      ? 'Prepare your enquiry, then review and send it in your email app.'
      : 'Our online inbox is currently unavailable. You can prepare and copy an enquiry here.'}</p>
    <form className="ks-support-form ks-form" onSubmit={prepare} onChange={() => { setDraft(null); setStatus(''); requestKey.current = null }}>
      <RequiredNote />
      <fieldset disabled={sending}>
        <fieldset>
          <legend>Your details</legend>
          <div className="ks-form-pair">
            <Field label="Name"><input name="name" autoComplete="name" maxLength={100} required={inquiryInboxEnabled || Boolean(storeContactEmail)} /></Field>
            <Field label="Email">
              <input name="email" type="email" autoComplete="email" maxLength={254} required={inquiryInboxEnabled || Boolean(storeContactEmail)} placeholder="name@example.com" />
            </Field>
          </div>
          <PhoneField country={place.country} onCountry={country => setPlace(placeAfterPick(place, country))} required={inquiryInboxEnabled} />
        </fieldset>
        <fieldset>
          <legend>Location</legend>
          <LocationFields value={place} change={setPlace} className="ks-form-pair" />
        </fieldset>
        <fieldset>
          <legend>Your message</legend>
          <Field label="Topic">
            <select name="topic" defaultValue="General enquiry">
              {['General enquiry', 'Product information', 'Gifting and bulk orders', 'Order support'].map(topic =>
                <option key={topic}>{topic}</option>)}
            </select>
          </Field>
          <MessageField label="Message" name="message" max={1500} />
        </fieldset>
        {inquiryInboxEnabled && <div className="ks-info-captcha">{captcha.widget}</div>}
        <button type="submit" className="button button-primary" disabled={sending || !captcha.ready} aria-busy={sending}>
          {inquiryInboxEnabled ? (sending ? 'Sending…' : 'Send enquiry') : 'Prepare enquiry'}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </fieldset>
    </form>
    <p className={status.startsWith('Enquiry sent') ? 'ks-info-status ks-form-status' : 'ks-info-status'} role="status" ref={statusLine} tabIndex={-1}>{status}</p>
    {draft && <section className="ks-support-draft" aria-label="Enquiry draft">
      <Field label="Enquiry draft"><textarea readOnly ref={preview} value={draft.subject + '\n\n' + draft.body} rows={4} /></Field>
      <div className="ks-info-actions">
        {storeContactEmail && <a className="button button-primary" href={storeEmailLink(draft.subject, draft.body)}>
          Open email app <Mail size={16} aria-hidden="true" />
        </a>}
        <button type="button" className="text-link" onClick={copy}><Copy size={16} aria-hidden="true" /> Copy draft</button>
      </div>
    </section>}
  </>
}

// Every info route opens this page; its form follows the route.
const formTopics: Record<string, string> = { 'bulk-enquiry': 'bulk-enquiry', 'festival-preorders': 'festival-preorders', grievance: 'grievance' }

// Contact details and every help topic on one page: information on the left, the enquiry form on the right.
export function InfoPage({ page }: { page: string }) {
  const formTopic = formTopics[page]
  const root = useRef<HTMLElement>(null)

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
      const target = root.current?.querySelector<HTMLElement>(page === 'contact' ? '#info-contact-title' : `#info-${page} > summary`)
      if (!target) return
      target.focus({ preventScroll: true })
      // Contact is the first section: open at the top, with the page heading and section links, when its heading fits there.
      if (page === 'contact' && target.getBoundingClientRect().bottom + window.scrollY <= window.innerHeight) window.scrollTo({ top: 0, behavior: 'instant' })
      else (target.closest('section, details') ?? target).scrollIntoView({ block: 'start', behavior: 'instant' })
    }) })
    return () => window.cancelAnimationFrame(frame)
  }, [page])

  const chips = [['contact', 'Contact'], ...Object.entries(topics).map(([route, topic]) => [route, topic.title])]

  return (
    <article className="ks-info" id="module-content" ref={root}>
      <header className="ks-info-head">
        <h1>Contact and help</h1>
        <nav aria-label="On this page" className="ks-info-chips">
          {chips.map(([route, label]) => <Link key={route} to={'/' + route} aria-current={route === page ? 'page' : undefined}>{label}</Link>)}
        </nav>
      </header>
      <div className="ks-info-grid">
        <section className="ks-info-contact" aria-labelledby="info-contact-title">
          <h2 id="info-contact-title" tabIndex={-1}>Contact us</h2>
          <p>Planning a gift, choosing sweets for a celebration, or checking on an order? Tell us how we can help.</p>
          <ul className="ks-info-details">
            <li><MapPin size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Visit our store</b><address>{storeAddress}</address></span></li>
            <li><Phone size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Call the shop</b><a href={storePhoneHref}>{storePhone}</a></span></li>
            <li><Mail size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Email us</b><a href={`mailto:${storeEmail}`}>{storeEmail}</a>{storeContactEmail !== storeEmail && <a href={storeEmailLink('Shop enquiry')}>{storeContactEmail}</a>}</span></li>
            <li><ArrowRight size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Placed an order?</b><Link to="/track-order">Track an order</Link></span></li>
            <li><Clock3 size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Opening hours</b>Please call the shop to confirm visiting hours.</span></li>
          </ul>
        </section>

        <section className="ks-info-form" aria-labelledby="info-form-title" data-clarity-mask="True">
          <h2 id="info-form-title">Write to us</h2>
          {formTopic ? <>
            <p className="ks-info-form-topic">About: <b>{topics[formTopic].title}</b></p>
            <EnquiryForm key={formTopic} topic={topics[formTopic]} />
          </> : <GeneralForm />}
        </section>

        <div className="ks-info-help">
          {Object.entries(topics).map(([route, topic]) => (
            <details key={route} id={'info-' + route} open={route === page || undefined}>
              <summary><h2>{topic.title}</h2></summary>
              <p>{topic.intro}</p>
              {route === 'privacy' && <p><Link to="/cookies">Read the cookie policy</Link></p>}
              {topic.entries.map(([heading, copy, id]) => <div key={heading}><h3 id={id} tabIndex={id ? -1 : undefined}>{heading}</h3><p>{copy}</p></div>)}
              {route === 'cookies' && <p><button type="button" className="button button-primary"
                onClick={() => window.dispatchEvent(new Event('sks-cookie-settings'))}>Change cookie settings</button></p>}
            </details>
          ))}
        </div>
      </div>
    </article>
  )
}
