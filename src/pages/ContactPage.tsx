import { useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { optimizedCloudinaryImage } from '../../shared/cloudinaryMedia'

import {
  ArrowRight,
  ChevronRight,
  Copy,
  HelpCircle,
  Mail,
  MessageCircle,
  Package,
  RotateCcw,
  Truck,
  MapPin,
  Phone,
} from 'lucide-react'

import {
  contactLinks,
  storeAddress,
  storeContactEmail,
  storeEmailLink,
  storePhone,
  storePhoneHref,
} from '../data/storeContact'

import './ContactPage.css'
import { checkEnquiryContact, inquiryInboxEnabled, sendInquiry } from '../data/inquiryClient'
import { reportFieldError } from '../data/formValidation'
import { useInquiryCaptcha } from '../components/InquiryCaptcha'
import { LocationFields, submittedLocation } from '../components/LocationFields'

const supportIcons = {
  contact: Mail,
  faq: HelpCircle,
  'track-order': Package,
  shipping: Truck,
  returns: RotateCcw,
  grievance: MessageCircle,
}

export function ContactPage() {
  const [draft, setDraft] = useState<{
    subject: string
    body: string
  } | null>(null)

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

    const value = (name: string) =>
      String(fields.get(name) ?? '').trim()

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

    const contact = [
      value('name'),
      value('email'),
      value('phone'),
    ]
      .filter(Boolean)
      .join(' · ')

    setDraft({
      subject: value('topic'),
      body: [
        value('message'),
        contact,
        [location.city, location.state, location.pincode, location.country].filter(Boolean).join(', '),
      ]
        .filter(Boolean)
        .join('\n\n'),
    })

    setStatus('Your draft is ready. It has not been sent.')
  }

  async function copy() {
    if (!draft) return

    try {
      await navigator.clipboard.writeText(
        draft.subject + '\n\n' + draft.body
      )

      setStatus('Draft copied.')
    } catch {
      preview.current?.focus()
      preview.current?.select()

      setStatus(
        'Draft selected. Use your device’s copy command.'
      )
    }
  }

  return (
    <article
      className="contact-studio"
      id="module-content"
    >

      {/* =========================================
          CONTACT HERO SECTION
      ========================================== */}

      <header className="cs-intro">

        <div className="cs-intro-copy">

          <div className="cs-eyebrow">
            <span />
            WE ARE HERE TO HELP
            <span />
          </div>

          <h1>
            Contact <em>us.</em>
          </h1>

          <p className="cs-intro-description">
            Planning a gift, choosing sweets for a
            celebration, or checking on an order?
            Tell us how we can help.
          </p>

          <div className="cs-contact-divider" />

          {/* Contact information */}

          <div className="cs-contact-details">

            {/* Address */}

            <div className="cs-contact-item">

              <div className="cs-contact-icon">
                <MapPin size={21} strokeWidth={1.5} />
              </div>

              <div className="cs-contact-text">

                <span className="cs-contact-label">
                  Visit our store
                </span>

                <address>
                  {storeAddress}
                </address>

              </div>

            </div>

            {/* Phone */}

            <a
              className="cs-contact-item"
              href={storePhoneHref}
            >

              <div className="cs-contact-icon">
                <Phone size={20} strokeWidth={1.5} />
              </div>

              <div className="cs-contact-text">

                <span className="cs-contact-label">
                  Call the shop
                </span>

                <span className="cs-contact-value">
                  {storePhone}
                </span>

              </div>

            </a>

            {/* Email */}

            {storeContactEmail && (
              <a
                className="cs-contact-item"
                href={storeEmailLink('Shop enquiry')}
              >

                <div className="cs-contact-icon">
                  <Mail size={21} strokeWidth={1.5} />
                </div>

                <div className="cs-contact-text">

                  <span className="cs-contact-label">
                    Email us
                  </span>

                  <span className="cs-contact-value">
                    {storeContactEmail}
                  </span>

                </div>

              </a>
            )}

          </div>

        </div>

        {/* Existing sweet-maker image */}

        <div className="cs-intro-visual">

          <img
            className="cs-intro-photo"
            src={optimizedCloudinaryImage('/brand/kaju-katli-maker.webp', 960)}
            alt="Preparing traditional kaju katli"
            decoding="async"
            {...{ fetchpriority: 'high' }}
          />

        </div>

      </header>

      {/* =========================================
          CUSTOMER SUPPORT AND ENQUIRY FORM
      ========================================== */}

      <div className="cs-body">

        <nav
          className="cs-directory"
          aria-label="Contact and support"
        >

          <h2>Customer support</h2>

          {contactLinks.map(link => {

            const Icon =
              supportIcons[
                link.route as keyof typeof supportIcons
              ] ?? MessageCircle

            return (
              <Link
                key={link.route}
                to={link.href}
                aria-current={
                  link.route === 'contact'
                    ? 'page'
                    : undefined
                }
              >

                <Icon size={18} />

                <span>
                  {link.label}
                </span>

                <ChevronRight size={15} />

              </Link>
            )
          })}

        </nav>

        {/* Message form */}

        <section
          className="cs-message"
          aria-labelledby="cs-message-title"
          data-clarity-mask="True"
        >

          <h2 id="cs-message-title">
            Write to us
          </h2>

          <p>
            {inquiryInboxEnabled ? 'Send an enquiry and keep its reference for follow-up.' : storeContactEmail
              ? 'Prepare your enquiry, then review and send it in your email app.'
              : 'Our online inbox is currently unavailable. You can prepare and copy an enquiry here.'}
          </p>

          <form
            onSubmit={prepare}
            onChange={() => {
              setDraft(null)
              setStatus('')
              requestKey.current = null
            }}
          >
            <fieldset className="cs-submit-fields" disabled={sending}>
              <div className="cs-fields">

                <label>
                  Your name

                  <input
                    name="name"
                    autoComplete="name"
                    maxLength={100}
                    required={inquiryInboxEnabled || Boolean(storeContactEmail)}
                  />
                </label>

                <label>
                  Email address

                  <input
                    name="email"
                    type="email"
                    autoComplete="email"
                    maxLength={254}
                    required={inquiryInboxEnabled || Boolean(storeContactEmail)}
                  />
                </label>

              </div>

              <label>Mobile number with country code
                <input name="phone" type="tel" autoComplete="tel" required={inquiryInboxEnabled}
                  pattern="\+[1-9][0-9]{7,14}" maxLength={16} placeholder="+91" />
              </label>
              <LocationFields key={locationVersion} className="cs-fields" />

              <label>
                Enquiry topic

                <select
                  name="topic"
                  defaultValue="General enquiry"
                >

                  {[
                    'General enquiry',
                    'Product information',
                    'Gifting and bulk orders',
                    'Order support',
                  ].map(topic => (
                    <option key={topic}>
                      {topic}
                    </option>
                  ))}

                </select>

              </label>

              <label>
                Your message

                <textarea
                  name="message"
                  rows={4}
                  maxLength={1500}
                  required
                />

              </label>

              {captcha.widget}
              <button
                type="submit"
                className="cs-primary"
                disabled={sending || !captcha.ready}
              >
                {inquiryInboxEnabled ? (sending ? 'Sending…' : 'Send enquiry') : 'Prepare enquiry'}

                <ArrowRight size={16} />
              </button>
            </fieldset>
          </form>

          <p
            className="cs-status"
            role="status"
          >
            {status}
          </p>

          {/* Enquiry draft */}

          {draft && (
            <section
              className="cs-draft"
              aria-label="Enquiry draft"
            >

              <label>
                Enquiry draft

                <textarea
                  readOnly
                  ref={preview}
                  value={
                    draft.subject +
                    '\n\n' +
                    draft.body
                  }
                  rows={4}
                />

              </label>

              <div>

                {storeContactEmail && (
                  <a
                    className="cs-primary"
                    href={storeEmailLink(
                      draft.subject,
                      draft.body
                    )}
                  >
                    Open email app

                    <Mail size={16} />
                  </a>
                )}

                <button
                  type="button"
                  onClick={copy}
                >
                  <Copy size={16} />

                  Copy draft
                </button>

              </div>

            </section>
          )}

        </section>

      </div>

    </article>
  )
}
