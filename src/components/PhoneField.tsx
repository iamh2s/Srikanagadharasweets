import type { ChangeEvent } from 'react'
import { Field } from './Field'

// An empty country counts as India: the forms start there.
export const isIndia = (country = '') => ['', 'india'].includes(country.trim().toLowerCase())

// "+91 98765 43210", "919876543210" and "098765 43210" all give 9876543210; anything else is left for the pattern to flag.
export function cleanIndianMobile(typed: string) {
  const digits = typed.replace(/[\s-]/g, '').replace(/^\+91/, '')
  if (/^91\d{10}$/.test(digits)) return digits.slice(2)
  if (/^0\d{10}$/.test(digits)) return digits.slice(1)
  return digits
}

// The number as the shop receives it: +91 goes back in front of an Indian number.
export const fullPhone = (value: string, country?: string) => (value && isIndia(country) ? '+91' + value : value)

// One mobile number field for every form. For India a fixed, uneditable +91 sits in front of the 10 digits;
// for any other country it is the full international number. Controlled when value is given, otherwise uncontrolled.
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

  function change(event: ChangeEvent<HTMLInputElement>) {
    if (!india) return onChange?.(event.target.value)
    const cleaned = cleanIndianMobile(event.target.value)
    if (onChange) onChange(cleaned)
    else if (cleaned !== event.target.value) event.target.value = cleaned
  }

  // The hint names the +91, so screen readers hear it with the field.
  return <Field label={india ? label : label + ' with country code'} prefix={india ? '+91' : undefined}
    hint={india ? '10 digits, after the fixed +91' : 'Start with + and the country code, digits only'}>
    {/* maxLength leaves room for a pasted "+91 98765 43210"; the change handler cuts it to the 10 digits. */}
    <input name={name} type="tel" required={required} value={value} defaultValue={defaultValue} onChange={change} maxLength={16}
      {...(india
        ? { inputMode: 'numeric' as const, autoComplete: 'tel-national', pattern: '[6-9][0-9]{9}', placeholder: '98765 43210', 'data-error': 'Enter a 10-digit Indian mobile number' }
        : { autoComplete: 'tel', pattern: '\\+[1-9][0-9]{7,14}', placeholder: '+6591234567', 'data-error': 'Enter + and the country code, then the number, digits only' })} />
  </Field>
}
