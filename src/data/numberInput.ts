import type { ChangeEvent } from 'react'

// Number boxes refuse letters and symbols as they are typed, pasted or autofilled: the text is cleaned in onChange.
// The server stays the authority on what a number must be.

// Digits only (ASCII 0-9), cut to max when one is given.
export function digitsOnly(typed: string, max?: number) {
  const digits = typed.replace(/\D/g, '')
  return max === undefined ? digits : digits.slice(0, max)
}

// Money: digits and one decimal point, at most `places` decimals. "12a.5.0" gives "12.50".
export function decimalOnly(typed: string, places = 2) {
  const kept = typed.replace(/[^\d.]/g, '')
  const dot = kept.indexOf('.')
  return dot < 0 ? kept : kept.slice(0, dot + 1) + kept.slice(dot + 1).replace(/\./g, '').slice(0, places)
}

// India's PIN code is six digits; other countries' postcodes (UK, Canada) have letters, so they stay as typed.
export const cleanPincode = (typed: string, india: boolean) => (india ? digitsOnly(typed, 6) : typed)

// For a box React does not control: writes the cleaned text back when something was dropped.
export function keepClean(clean: (typed: string) => string) {
  return (event: ChangeEvent<HTMLInputElement>) => {
    const cleaned = clean(event.target.value)
    if (cleaned !== event.target.value) event.target.value = cleaned
  }
}
