import type { ChangeEvent } from 'react'
import { Field } from './Field'
import { findCountry, useCountries } from '../data/countries'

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

// One mobile number field for every form. The chosen country's dialling code sits in front as fixed, uneditable text:
// +91 and the 10 digits for India; for another country "+code" and its national number. A country without a known
// code gets the full international field. Controlled when value is given, otherwise uncontrolled.
export function PhoneField({ country, label = 'Mobile number', name = 'phone', required, value, defaultValue, onChange }: {
  country?: string
  label?: string
  name?: string
  required?: boolean
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
}) {
  const india = isIndia(country)
  const abroad = findCountry(useCountries(!india), country)
  const dial = india ? '91' : abroad?.dial
  const length = dial && nationalLength(dial)

  function change(event: ChangeEvent<HTMLInputElement>) {
    const typed = event.target.value
    const cleaned = india ? cleanIndianMobile(typed) : dial && abroad ? cleanNationalNumber(typed, dial, abroad.code) : typed
    if (onChange) onChange(cleaned)
    else if (cleaned !== typed) event.target.value = cleaned
  }

  const rule = india
    ? { pattern: '[6-9][0-9]{9}', placeholder: '98765 43210', 'data-error': 'Enter a 10-digit Indian mobile number' }
    : length
      ? { pattern: `[0-9]{${length.min},${length.max}}`, 'data-error': `Enter the ${length.min} to ${length.max} digits after +${dial}` }
      : { pattern: '\\+[1-9][0-9]{7,14}', placeholder: '+6591234567', 'data-error': 'Enter + and the country code, then the number, digits only' }

  // The hint names the code, so screen readers hear it with the field.
  return <Field label={dial ? label : label + ' with country code'} prefix={dial ? '+' + dial : null}
    hint={india ? '10 digits, after the fixed +91' : length ? `${length.min} to ${length.max} digits, after the fixed +${dial}` : 'Start with + and the country code, digits only'}>
    {/* maxLength leaves room for a pasted "+91 98765 43210"; the change handler cuts it to the digits. */}
    <input name={name} type="tel" required={required} value={value} defaultValue={defaultValue} onChange={change} maxLength={20}
      inputMode={dial ? 'numeric' : undefined} autoComplete={dial ? 'tel-national' : 'tel'} data-dial={dial} {...rule} />
  </Field>
}
