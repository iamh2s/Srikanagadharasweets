// The server's own words on an error reply ({ error: { message } }). Its messages are generic and safe to show, as on a 429
// "Please try again later."; anything that is not a short text (an HTML error page from a proxy, a missing body) gives undefined.
export function serverMessage(body: unknown) {
  const message = (body as { error?: { message?: unknown } } | null | undefined)?.error?.message
  return typeof message === 'string' && message.trim() && message.length <= 200 ? message : undefined
}

// An error that carries the server's text, so a screen can tell it from a network failure (whose text is the browser's).
export class ServerMessage extends Error {}

export const profileSaveMessage = (status: number, body: unknown) =>
  status === 401 ? 'Sign in again to continue.' : serverMessage(body) ?? 'Your details could not be saved. Retry or continue without saving.'

export const signOutMessage = (error: unknown) =>
  error instanceof ServerMessage ? error.message : 'Sign-out could not be confirmed. Please try again.'
