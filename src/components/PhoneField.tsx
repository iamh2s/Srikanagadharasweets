import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { Field } from './Field'
import { CountryPicker } from './CountryPicker'
import { loadCountries, useCountries, type Country } from '../data/countries'
import { followBox, INDIA, pickerGroups, resolveOwnCountry } from '../data/countryPicker'
import { digitsOnly } from '../data/numberInput'

// An empty country counts as India: the forms start there.
export const isIndia = (country = '') => ['', 'india'].includes(country.trim().toLowerCase())

// "+91 98765 43210", "919876543210" and "098765 43210" all give 9876543210; anything else is left for the pattern to flag.
export function cleanIndianMobile(typed: string) {
  const digits = typed.replace(/[\s-]/g, '').replace(/^\+91/, '')
  if (/^91\d{10}$/.test(digits)) return digits.slice(2)
  if (/^0\d{10}$/.test(digits)) return digits.slice(1)
  return digits
}

// Italy, San Marino and the Vatican keep their leading 0: it is part of the number, not a trunk prefix.
const keepsZero = ['IT', 'SM', 'VA']

// What the phone box keeps: digits only, whatever was typed or pasted. A typed "+code" is stripped only when it is the chosen
// country's ("+91 98765 43210" gives 9876543210); another code leaves its digits for the pattern to flag. With no code chosen the
// full international number keeps one leading "+" and digits. Text around the number ("Call me on +91 98765 43210") is dropped.
// The digits are cut at 15, the most a phone number has; a number a few digits too long is not trimmed into a valid-looking one,
// it stays long and the pattern flags it.
const MOST_DIGITS = 15
export function cleanPhoneInput(typed: string, dial?: string, code?: string) {
  if (!dial) return (/^[^\d]*\+/.test(typed) ? '+' : '') + digitsOnly(typed, MOST_DIGITS)
  const compact = typed.replace(/[^\d+]/g, '')
  return digitsOnly(code === 'IN' ? cleanIndianMobile(compact) : cleanNationalNumber(compact, dial, code ?? ''), MOST_DIGITS)
}

// The number to show after a change of country: the typed text is cleaned again for the new code, so a "+65 9123 4567" pasted
// under GB (stored as 6591234567) loses its 65 under Singapore. It goes back to the typed text only while the box still holds
// what that text gave, so an edited number is never rebuilt from older text.
type Dialling = { dial?: string; code?: string }
export function recleanForCountry(value: string, typed: string, from: Dialling, to: Dialling) {
  const source = typed && cleanPhoneInput(typed, from.dial, from.code) === value ? typed : value
  return cleanPhoneInput(source, to.dial, to.code)
}

// The national number for a country with dialling code dial: separators, a typed "+dial" or "00dial" and one trunk 0 go.
// "07700 900123" (GB, 44) gives 7700900123; "+1 (415) 555-0123" (US, 1) gives 4155550123.
export function cleanNationalNumber(typed: string, dial: string, code: string) {
  let digits = typed.replace(/[\s().-]/g, '')
  for (const lead of ['+' + dial, '00' + dial]) if (digits.startsWith(lead)) { digits = digits.slice(lead.length); break }
  return keepsZero.includes(code) ? digits : digits.replace(/^0/, '')
}

// The full number must be 8 to 15 digits (+ and 1-4 for the code, as the server checks), so the national part fits around it.
export const nationalLength = (dial: string) => ({ min: Math.max(4, 8 - dial.length), max: 15 - dial.length })

// The number as the shop receives it: "+", the dialling code, then the national digits; an international number as typed.
export const fullPhone = (value: string, dial?: string) => (value && dial ? '+' + dial + value : value)

// The submitted number of a form's PhoneField, with the dialling code its prefix showed.
export function submittedPhone(form: HTMLFormElement, name = 'phone') {
  const field = form.elements.namedItem(name)
  return field instanceof HTMLInputElement ? fullPhone(field.value.trim(), field.dataset.dial) : ''
}

// One mobile number field for every form. A country-code button sits in front of the number: India (+91, 10 digits) to start,
// or the form's own country when it has a dialling code, until the visitor picks one from the list. Another country takes
// its national number after "+code"; with no code at all the field is the full international number. Controlled when value
// is given, otherwise uncontrolled. pickCountry={false} keeps a fixed code with no list, for a form the server only takes Indian numbers on.
export function PhoneField({ country, onCountry, label = 'Mobile number', name = 'phone', required, value, defaultValue, onChange, pickCountry = true, note }: {
  note?: string // said before the hint, and read with the field
  country?: string
  onCountry?: (country: Country) => void // the visitor picked a country on the button: a form with a Country box sets it
  pickCountry?: boolean
  label?: string
  name?: string
  required?: boolean
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
}) {
  const [picked, setPicked] = useState<Country | null>(null)
  const [opened, setOpened] = useState(false)
  const [opens, setOpens] = useState(0) // each opening of the card, so a failed list is asked for again
  const [failed, setFailed] = useState(false)
  const startsIndian = isIndia(country)
  // The list loads when the card first opens (or at once, when the form's own country is not India and its code is needed).
  const shared = useCountries(opened || !startsIndian)
  const [late, setLate] = useState<Country[]>([]) // the answer to a retry, when the first one had failed
  const list = shared.length ? shared : late
  const wantList = opened || !startsIndian
  // Opening the card asks again after a failure, so a later success fills the list.
  useEffect(() => { if (wantList) void loadCountries().then(items => { setFailed(!items.length); setLate(items) }) }, [wantList, opens])
  const own = resolveOwnCountry(country, list)
  // The button follows the form's Country box (and a pick sets the box through onCountry), so there is one country.
  const [followed, setFollowed] = useState<string>()
  const follow = followBox(picked, country, own, followed)
  if (follow.followed !== followed) { setFollowed(follow.followed); setPicked(follow.picked) }
  const listDown = failed && !own // a foreign country in the box and no list: the code is unknown, so none is shown
  const current = (pickCountry && !listDown && picked) || own
  const india = current?.code === 'IN'
  const dial = current?.dial
  const length = dial && nationalLength(dial)
  const groups = pickerGroups(list, own && own.code !== 'IN' ? [INDIA, own] : [INDIA])
  const picker = <CountryPicker current={current} pinned={groups.pinned} rest={groups.rest} status={failed ? 'failed' : list.length ? 'ready' : 'loading'}
    onOpen={() => { setOpened(true); setOpens(count => count + 1) }} onPick={item => { setPicked(item); onCountry?.(item) }} />

  // A number already typed is cleaned again for a new country's code ("+65 9123 4567" under Singapore loses its +65).
  const box = useRef<HTMLInputElement>(null)
  const last = useRef({ code: current?.code, dial, typed: '' }) // the country the box was last cleaned for, and the text typed
  useEffect(() => {
    const before = last.current
    if (before.code === current?.code) return // only a change of country, never the first render
    last.current = { code: current?.code, dial, typed: before.typed }
    const input = box.current
    if (!input?.value) return
    const cleaned = recleanForCountry(input.value, before.typed, before, { dial, code: current?.code })
    if (cleaned === input.value) return
    if (onChange) onChange(cleaned)
    else input.value = cleaned
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dial, current?.code])

  function change(event: ChangeEvent<HTMLInputElement>) {
    const typed = event.target.value
    last.current.typed = typed
    const cleaned = cleanPhoneInput(typed, dial, current?.code)
    if (onChange) onChange(cleaned)
    else if (cleaned !== typed) event.target.value = cleaned
  }

  const rule = india
    ? { pattern: '[6-9][0-9]{9}', placeholder: '98765 43210', 'data-error': 'Enter a 10-digit Indian mobile number' }
    : length
      ? { pattern: `[0-9]{${length.min},${length.max}}`, 'data-error': `Enter the ${length.min} to ${length.max} digits after +${dial}` }
      : { pattern: '\\+[1-9][0-9]{7,14}', placeholder: '+6591234567', 'data-error': 'Enter + and the country code, then the number, digits only' }

  // The hint names the code, so screen readers hear it with the field.
  return <Field label={dial ? label : label + ' with country code'} className={pickCountry ? 'ks-phone-field' : undefined} prefix={pickCountry ? picker : dial ? '+' + dial : null}
    hint={(note ? note + ' ' : '') + (india ? '10 digits, after the fixed +91' : dial ? `Digits after the fixed +${dial}` : 'Start with + and the country code, digits only')}>
    {/* maxLength leaves room for a pasted line such as "Call me on +91 98765 43210" (the browser cuts a paste before the change handler can clean it); the handler keeps the digits. */}
    <input ref={box} name={name} type="tel" required={required} value={value} defaultValue={defaultValue} onChange={change} maxLength={40}
      inputMode={dial ? 'numeric' : undefined} autoComplete={dial ? 'tel-national' : 'tel'} data-dial={dial} {...rule} />
  </Field>
}
