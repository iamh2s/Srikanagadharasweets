import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, Clock3, Copy, Heart, Leaf, Mail, MapPin, Phone } from 'lucide-react'
import { storeAddress, storeContactEmail, storeEmailLink, storePhone, storePhoneHref } from '../data/storeContact'
import './InfoPage.css'
import { topics, type Topic } from '../../shared/supportTopics'
import { checkEnquiryContact, inquiryInboxEnabled, sendInquiry } from '../data/inquiryClient'
import { reportFieldError } from '../data/formValidation'
import { useInquiryCaptcha } from '../components/InquiryCaptcha'
import { LocationFields, submittedLocation } from '../components/LocationFields'

function EnquiryForm({ topic }: { topic: Topic }) {
  const isGift = topic.request === 'bulk' || topic.request === 'festival'

  const [draft, setDraft] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [sending, setSending] = useState(false)
  const [locationVersion, setLocationVersion] = useState(0)
  const requestKey = useRef<string | null>(null)
  const draftField = useRef<HTMLTextAreaElement>(null)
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
    if (!details) return reportFieldError(form, 'details', 'Enter the details of your enquiry.')
    if (inquiryInboxEnabled && !checkEnquiryContact(form, name, email)) return
    const location = submittedLocation(values)
    const phone = String(values.get('phone') ?? '').trim()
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
        setLocationVersion(version => version + 1)
      } catch (error) { setCopyStatus(error instanceof Error ? error.message : 'The enquiry could not be sent.') }
      finally { captcha.reset(); setSending(false) }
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
    <div data-clarity-mask="True"><form className="ks-support-form" onSubmit={openDraft} onChange={() => { setDraft(''); setCopyStatus(''); requestKey.current = null }}>
      <fieldset className="ks-support-submit-fields" disabled={sending}>
        {inquiryInboxEnabled && <div className="ks-support-fields">
          <label>Your name<input name="name" maxLength={100} autoComplete="name" required /></label>
          <label>Email address<input name="email" type="email" maxLength={254} autoComplete="email" required /></label>
        </div>}
        <label>Mobile number with country code
          <input name="phone" type="tel" autoComplete="tel" required={inquiryInboxEnabled}
            pattern="\+[1-9][0-9]{7,14}" maxLength={16} placeholder="+91" />
        </label>
        <LocationFields key={locationVersion} className="ks-support-fields" />
        {isGift ? (
          <div className="ks-support-fields">
            <label>Approximate quantity<input name="quantity" type="number" required min="1" step="1" /></label>
            <label>Preferred date (optional)<input name="date" type="date" /></label>
          </div>
        ) : <label>Order reference (optional)<input name="reference" maxLength={80} /></label>}
        <label>{isGift ? 'Products, pack sizes and delivery requirements' : 'Tell us what happened'}
          <textarea name="details" rows={4} maxLength={1200} required />
        </label>
        <p>{inquiryInboxEnabled ? 'We’ll use your email address to reply.' : storeContactEmail ? 'Review the draft in your email app before sending.' : 'Email enquiries are currently unavailable. Prepare a draft to copy and keep on your device.'}</p>
        {inquiryInboxEnabled && <div className="ks-info-captcha">{captcha.widget}</div>}
        <button className="button button-primary" type="submit" disabled={sending || !captcha.ready}>{inquiryInboxEnabled ? (sending ? 'Sending…' : 'Send enquiry') : storeContactEmail ? 'Open email draft' : 'Prepare draft'}</button>
      </fieldset>
      {inquiryInboxEnabled && <p role="status">{copyStatus}</p>}
    </form>
    {draft && <section className="ks-support-draft" aria-label="Prepared enquiry">
      <p role="status">Draft ready. Your enquiry has not been sent.</p>
      <label>Your draft<textarea name="support-draft" ref={draftField} readOnly rows={6} value={draft} /></label>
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
  const [locationVersion, setLocationVersion] = useState(0)
  const requestKey = useRef<string | null>(null)
  const preview = useRef<HTMLTextAreaElement>(null)
  const captcha = useInquiryCaptcha()

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    const location = submittedLocation(fields)
    const value = (name: string) => String(fields.get(name) ?? '').trim()

    if (!value('message')) return reportFieldError(form, 'message', 'Please enter your message.')
    if ((inquiryInboxEnabled || storeContactEmail) && !checkEnquiryContact(form, value('name'), value('email'))) return

    if (inquiryInboxEnabled) {
      if (sending || !captcha.ready) return
      setSending(true)
      setStatus('')
      try {
        requestKey.current ??= crypto.randomUUID()
        const reference = await sendInquiry({ name: value('name'), email: value('email'),
          phone: value('phone') || undefined,
          subject: value('topic'), message: value('message'), location }, requestKey.current, captcha.token)
        setStatus('Enquiry sent. Reference ' + reference)
        requestKey.current = null
        form.reset()
        setLocationVersion(version => version + 1)
      } catch (error) {
        setStatus(error instanceof Error ? error.message : 'The enquiry could not be sent.')
      } finally { captcha.reset(); setSending(false) }
      return
    }

    const contact = [value('name'), value('email'), value('phone')].filter(Boolean).join(' · ')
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
    <form className="ks-support-form" onSubmit={prepare} onChange={() => { setDraft(null); setStatus(''); requestKey.current = null }}>
      <fieldset className="ks-support-submit-fields" disabled={sending}>
        <div className="ks-support-fields">
          <label>Your name
            <input name="name" autoComplete="name" maxLength={100} required={inquiryInboxEnabled || Boolean(storeContactEmail)} />
          </label>
          <label>Email address
            <input name="email" type="email" autoComplete="email" maxLength={254} required={inquiryInboxEnabled || Boolean(storeContactEmail)} />
          </label>
        </div>
        <label>Mobile number with country code
          <input name="phone" type="tel" autoComplete="tel" required={inquiryInboxEnabled}
            pattern="\+[1-9][0-9]{7,14}" maxLength={16} placeholder="+91" />
        </label>
        <LocationFields key={locationVersion} className="ks-support-fields" />
        <label>Enquiry topic
          <select name="topic" defaultValue="General enquiry">
            {['General enquiry', 'Product information', 'Gifting and bulk orders', 'Order support'].map(topic =>
              <option key={topic}>{topic}</option>)}
          </select>
        </label>
        <label>Your message
          <textarea name="message" rows={4} maxLength={1500} required />
        </label>
        {inquiryInboxEnabled && <div className="ks-info-captcha">{captcha.widget}</div>}
        <button type="submit" className="button button-primary" disabled={sending || !captcha.ready}>
          {inquiryInboxEnabled ? (sending ? 'Sending…' : 'Send enquiry') : 'Prepare enquiry'}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </fieldset>
    </form>
    <p className="ks-info-status" role="status">{status}</p>
    {draft && <section className="ks-support-draft" aria-label="Enquiry draft">
      <label>Enquiry draft
        <textarea readOnly ref={preview} value={draft.subject + '\n\n' + draft.body} rows={4} />
      </label>
      <div className="ks-info-actions">
        {storeContactEmail && <a className="button button-primary" href={storeEmailLink(draft.subject, draft.body)}>
          Open email app <Mail size={16} aria-hidden="true" />
        </a>}
        <button type="button" className="text-link" onClick={copy}><Copy size={16} aria-hidden="true" /> Copy draft</button>
      </div>
    </section>}
  </>
}

const values = [
  { icon: Leaf, title: 'Honest ingredients', text: 'We start with ingredients chosen for flavour, freshness, and the care they deserve.' },
  { icon: Clock3, title: 'Time-honoured craft', text: 'Good things take patience. We hold close to the methods that make every bite familiar.' },
  { icon: Heart, title: 'Made for sharing', text: 'Every box is prepared with one simple thought: who will you share it with?' },
]

// Every info route opens this page; its form follows the route.
const formTopics: Record<string, string> = { 'bulk-enquiry': 'bulk-enquiry', 'festival-preorders': 'festival-preorders', grievance: 'grievance' }

// About, contact details and every help topic on one page: information on the left, the enquiry form on the right.
export function InfoPage({ page }: { page: string }) {
  const formTopic = formTopics[page]
  const root = useRef<HTMLElement>(null)

  // Open at the route's section: scroll it under the header, then move focus to its heading.
  useEffect(() => {
    // Scroll a frame after this render is painted: scrolling in the same frame as new content counts as a layout shift.
    let frame = window.requestAnimationFrame(() => { frame = window.requestAnimationFrame(() => {
      const target = root.current?.querySelector<HTMLElement>(
        page === 'our-story' ? '#info-about-title' : page === 'contact' ? '#info-contact-title' : `#info-${page} > summary`)
      if (!target) return
      target.focus({ preventScroll: true })
      // About is the first section: open at the top, with the page heading and section links, when its heading fits there.
      if (page === 'our-story' && target.getBoundingClientRect().bottom + window.scrollY <= window.innerHeight) window.scrollTo({ top: 0, behavior: 'instant' })
      else (target.closest('section, details') ?? target).scrollIntoView({ block: 'start', behavior: 'instant' })
    }) })
    return () => window.cancelAnimationFrame(frame)
  }, [page])

  const chips = [['our-story', 'About'], ['contact', 'Contact'], ...Object.entries(topics).map(([route, topic]) => [route, topic.title])]

  return (
    <article className="ks-info" id="module-content" ref={root}>
      <header className="ks-info-head">
        <h1>About, contact and help</h1>
        <nav aria-label="On this page" className="ks-info-chips">
          {chips.map(([route, label]) => <Link key={route} to={'/' + route} aria-current={route === page ? 'page' : undefined}>{label}</Link>)}
        </nav>
      </header>
      <div className="ks-info-grid">
        <section className="ks-info-about" aria-labelledby="info-about-title">
          <p className="ks-info-kicker">A note from our family</p>
          <h2 id="info-about-title" tabIndex={-1}>Some recipes carry <em>memories.</em></h2>
          <p>At Kanagadhara, sweetness has never been just about taste. It is the first box opened at a family gathering,
            the treat tucked into a visit, and the last piece someone saves for you.</p>
          <p className="ks-info-signature">Made with warmth, <b>Kanagadhara</b></p>
          <ul className="ks-info-values">
            {values.map(({ icon: Icon, title, text }) => <li key={title}>
              <Icon size={22} strokeWidth={1.5} aria-hidden="true" />
              <h3>{title}</h3>
              <p>{text}</p>
            </li>)}
          </ul>
        </section>

        <section className="ks-info-contact" aria-labelledby="info-contact-title">
          <h2 id="info-contact-title" tabIndex={-1}>Contact us</h2>
          <p>Planning a gift, choosing sweets for a celebration, or checking on an order? Tell us how we can help.</p>
          <ul className="ks-info-details">
            <li><MapPin size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Visit our store</b><address>{storeAddress}</address></span></li>
            <li><Phone size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Call the shop</b><a href={storePhoneHref}>{storePhone}</a></span></li>
            {storeContactEmail && <li><Mail size={20} strokeWidth={1.5} aria-hidden="true" /><span><b>Email us</b><a href={storeEmailLink('Shop enquiry')}>{storeContactEmail}</a></span></li>}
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
              {topic.entries.map(([heading, copy]) => <div key={heading}><h3>{heading}</h3><p>{copy}</p></div>)}
            </details>
          ))}
        </div>
      </div>
    </article>
  )
}
