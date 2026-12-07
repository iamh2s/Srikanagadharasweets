import { ANNOUNCEMENT_LIMITS, defaultAnnouncements } from '../../shared/announcements'

const storageKey = 'kanagadhara.announcements.v1'

/** Why a message cannot be saved, or '' when it can. The server checks the same rules and has the last word. */
export function announcementProblem(message: string) {
  const text = message.trim()
  if (!text) return 'Enter the message, or remove it.'
  if (/[\p{Cc}\u2028\u2029\p{Cs}]/u.test(text)) return 'Keep the message on one line, without special characters.'
  const length = [...text].length
  if (length > ANNOUNCEMENT_LIMITS.maxLength) return `Shorten the message to ${ANNOUNCEMENT_LIMITS.maxLength} characters (it has ${length}).`
  return ''
}

/** The list, trimmed, when it is one the server would accept; otherwise null. */
export function validAnnouncements(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length || value.length > ANNOUNCEMENT_LIMITS.maxMessages) return null
  if (!value.every(message => typeof message === 'string' && !announcementProblem(message))) return null
  return value.map(message => (message as string).trim())
}

/** What the bar shows before the API answers: the last list this browser saw, else the standard messages. */
export function storedAnnouncements(): string[] {
  try { return validAnnouncements(JSON.parse(localStorage.getItem(storageKey) ?? 'null')) ?? [...defaultAnnouncements] }
  catch { return [...defaultAnnouncements] }
}

export function storeAnnouncements(messages: string[]) {
  try { localStorage.setItem(storageKey, JSON.stringify(messages)) } catch { /* Storage is optional. */ }
}

// When this browser last saved the list. The CDN may answer the public route with the list from before that save for
// up to a minute (it ignores the browser's no-cache headers), so for 70 s this browser keeps the copy it saved.
const savedAtItem = 'kanagadhara.announcements.saved-at'
function recentlySaved() {
  try {
    const age = Date.now() - Number(localStorage.getItem(savedAtItem))
    return age >= 0 && age < 70_000
  } catch { return false }
}

/** The saved list from the public route; stored for the next page load. Throws if it is missing or invalid. */
export async function fetchAnnouncements() {
  if (recentlySaved()) return storedAnnouncements()
  const response = await fetch('/api/v1/announcements', { headers: { Accept: 'application/json' } })
  if (!response.ok) throw new Error('Announcements unavailable.')
  const messages = validAnnouncements((await response.json())?.data?.messages)
  if (!messages) throw new Error('Invalid announcements.')
  storeAnnouncements(messages)
  return messages
}

export type AdminAnnouncements = { messages: string[]; version: number; updatedAt: string | null }

function adminAnnouncements(body: unknown): AdminAnnouncements {
  const data = (body as { data?: Partial<AdminAnnouncements> } | null)?.data
  const messages = validAnnouncements(data?.messages)
  if (!messages || !Number.isSafeInteger(data?.version) || (data?.updatedAt !== null && typeof data?.updatedAt !== 'string')) {
    throw new Error('The announcement bar could not be read.')
  }
  return { messages, version: data.version as number, updatedAt: data.updatedAt as string | null }
}

export async function fetchAdminAnnouncements(signal?: AbortSignal) {
  const response = await fetch('/api/v1/admin/announcements', { cache: 'no-store', signal })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(body?.error?.message ?? 'The announcement bar could not be loaded.')
  return adminAnnouncements(body)
}

/** Saves the list; 'changed' when someone else saved first (409), so nothing was written. */
export async function saveAnnouncements(messages: string[], version: number, csrfToken: string): Promise<AdminAnnouncements | 'changed'> {
  const response = await fetch('/api/v1/admin/announcements', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ messages, version }),
  })
  const body = await response.json().catch(() => null)
  if (response.status === 409) return 'changed'
  if (!response.ok) throw new Error(body?.error?.message ?? 'The announcement bar could not be saved.')
  const saved = adminAnnouncements(body)
  storeAnnouncements(saved.messages) // this browser's storefront shows it at once
  try { localStorage.setItem(savedAtItem, String(Date.now())) } catch { /* Storage is optional. */ }
  return saved
}
