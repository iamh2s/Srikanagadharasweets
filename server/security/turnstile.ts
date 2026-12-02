import { z } from 'zod'

const verification = z.object({
  success: z.literal(true),
  hostname: z.string(),
  action: z.string(),
})

export function turnstile(siteKey: string, secret: string, hostname: string, request = fetch) {
  return {
    siteKey,
    async verify(token: string, action = 'login') {
      const response = await request('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: new URLSearchParams({ secret, response: token }),
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      })
      if (!response.ok) throw new Error('CAPTCHA verification unavailable')
      const result = verification.safeParse(await response.json())
      return result.success && result.data.hostname === hostname && result.data.action === action
    },
  }
}
