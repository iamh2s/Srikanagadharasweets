// A code a person shares (?code=RAVI10). Kept in this browser for 30 days, so the bag and the checkout can use it later.
// The server decides what it is worth: this only remembers the text.

const KEY = 'sks-gift-code'
const KEEP_MS = 30 * 24 * 60 * 60 * 1000
const CODE = /^[A-Za-z0-9]{3,20}$/

export function keptCode(now = Date.now()) {
  try {
    const stored = localStorage.getItem(KEY)
    if (!stored) return ''
    const { code, at } = JSON.parse(stored)
    if (typeof code === 'string' && CODE.test(code) && now - at < KEEP_MS) return code.toUpperCase()
    localStorage.removeItem(KEY) // Too old or unreadable: the cookie page says it is removed.
    return ''
  } catch { return '' }
}

export function forgetCode() {
  try { localStorage.removeItem(KEY) } catch { /* Storage is optional. */ }
}

/** The code in an address's query and the query without it, or null when there is no code we would send. */
export function codeInAddress(search: string) {
  const query = new URLSearchParams(search)
  const code = query.get('code')
  if (!code || !CODE.test(code)) return null
  query.delete('code')
  const rest = query.toString()
  return { code: code.toUpperCase(), search: rest ? '?' + rest : '' }
}

/** Run once before the router starts: keeps the code of a shared link and takes it out of the address bar. */
export function takeCodeFromAddress() {
  const found = codeInAddress(location.search)
  if (!found) return
  try { localStorage.setItem(KEY, JSON.stringify({ code: found.code, at: Date.now() })) } catch { return }
  history.replaceState(history.state, '', location.pathname + found.search + location.hash)
}

const answers = new Map<string, number | null>()

/** What a person's code takes off the sweets, or null: a normal coupon, a wrong or stopped code, or no answer just now. */
export async function giftPercent(code: string): Promise<number | null> {
  const known = answers.get(code)
  if (known !== undefined) return known
  const response = await fetch('/api/v1/gift/' + encodeURIComponent(code), { cache: 'no-store' }).catch(() => null)
  if (response?.status === 404) {
    answers.set(code, null)
    if (keptCode() === code) forgetCode()
    return null
  }
  // Too many questions or no network: keep the code and ask again later.
  const percent = response?.ok ? (await response.json().catch(() => null))?.data?.percentOff : null
  if (typeof percent !== 'number') return null
  answers.set(code, percent)
  return percent
}

/** What the bag and the checkout say. The order's own discount is the real one. */
export const giftLine = (code: string, percent: number) => `Code ${code}: ${percent}% off your sweets.`

/** Codes exist only with the real checkout. */
export const giftsOn = import.meta.env?.VITE_POSTGRES_CHECKOUT === '1'
