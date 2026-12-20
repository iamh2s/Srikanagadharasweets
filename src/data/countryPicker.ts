import type { Country } from './countries'

// The phone field's country list: pure helpers, so the picker's rules are testable without a browser.

// Pinned first and always known, so the picker works before (or without) the list from the server.
export const INDIA: Country = { name: 'India', code: 'IN', dial: '91' }

// The flag emoji for an ISO 3166 alpha-2 code: two regional indicator letters. Empty for anything else.
export const flagEmoji = (code: string) => /^[A-Za-z]{2}$/.test(code)
  ? String.fromCodePoint(...[...code.toUpperCase()].map(letter => 0x1f1e6 + letter.charCodeAt(0) - 65))
  : ''

// Windows has no flag emoji: it draws the two letters. A colourful pixel means a real flag was drawn.
// Checked once, in the browser; anywhere else (tests, the server) the 2-letter badge is used.
export function flagsSupported() {
  if (typeof document === 'undefined') return false
  try {
    const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    if (!context) return false
    context.font = '24px sans-serif'
    context.textBaseline = 'top'
    context.fillText(flagEmoji('CA'), 0, 0)
    const { data } = context.getImageData(0, 0, 40, 30)
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0 && Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]) > 40) return true
    }
  } catch { /* a blocked canvas means the badge */ }
  return false
}

// The code a form starts with: India, or its own country when the list has it. While the list is on its way a foreign
// country has no code yet (the international field shows). If the list could not load, a blank or Indian box gets +91 and a
// foreign one the same international field (never +91 beside Singapore). "International" (an older foreign number in the
// admin editor) is deliberately codeless and never becomes +91.
export function resolveOwnCountry(country: string | undefined, list: Country[]) {
  const name = (country ?? '').trim().toLowerCase()
  if (name === 'international') return undefined
  if (name === '' || name === 'india') return INDIA
  return list.find(item => item.name.toLowerCase() === name && item.dial)
}

// The phone button follows the form's Country box every time the box names a country with a dialling code (own), not only
// before the button was touched. Free text that names none leaves the button as it is, and so does a blank box. `followed`
// is the code the button last followed, so the same country typed again after a manual pick still moves it.
export function followBox(picked: Country | null, box: string | undefined, own: Country | undefined, followed: string | undefined) {
  return own && box?.trim() && own.code !== followed ? { picked: own, followed: own.code } : { picked, followed }
}

// Where Tab goes from the search box: on to the number, Shift+Tab back to the country button. The card sits at the end of the
// page, so the browser's own next stop would be "Skip to content" at the top.
export const tabLanding = (shift: boolean) => (shift ? 'button' : 'number')

// The pinned countries first, then every other country with a dialling code, A to Z.
export function pickerGroups(list: Country[], wanted: Country[]) {
  const pinned = wanted.filter((country, index) => wanted.findIndex(other => other.code === country.code) === index)
  const taken = new Set(pinned.map(country => country.code))
  const rest = list.filter(country => country.dial && !taken.has(country.code)).sort((a, b) => a.name.localeCompare(b.name))
  return { pinned, rest }
}

// Matches the name, the ISO code and the dialling digits ("91" and "+91" both find India); an empty search keeps the list.
export function searchCountries(list: Country[], query: string) {
  const text = query.trim().toLowerCase()
  if (!text) return list
  const digits = text.replace(/^\+/, '')
  const byDial = /^\d+$/.test(digits)
  return list.filter(country => country.name.toLowerCase().includes(text) || country.code.toLowerCase() === text
    || (byDial && Boolean(country.dial?.startsWith(digits))))
}

// What a screen reader hears for the button that opens the list.
export const pickerLabel = (country?: Country) => country?.dial ? `Country code, ${country.name} +${country.dial}` : 'Country code, not chosen'

// The row the arrow keys land on; null for a key the list does not use.
export function moveActive(key: string, active: number, count: number) {
  const last = Math.max(0, count - 1)
  if (key === 'ArrowDown') return Math.min(last, active + 1)
  if (key === 'ArrowUp') return Math.max(0, active - 1)
  if (key === 'Home') return 0
  if (key === 'End') return last
  return null
}
