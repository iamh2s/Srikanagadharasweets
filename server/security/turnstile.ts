import type { Request, Response } from 'express'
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

// The security check before a form or a WhatsApp code. False when it failed (the answer is sent).
export const humanCheck = (captcha: ReturnType<typeof turnstile> | undefined, fail: (res: Response, status: number, code: string, message: string) => unknown) =>
  async (req: Request, res: Response) => {
    if (!captcha) return true
    const token = z.string().min(1).max(2048).safeParse(req.get('X-Captcha-Token'))
    if (!token.success) return fail(res, 403, 'CAPTCHA_REQUIRED', 'Please complete the security check.'), false
    let valid: boolean
    try { valid = await captcha.verify(token.data, 'inquiry') }
    catch { return fail(res, 503, 'CAPTCHA_UNAVAILABLE', 'The security check is unavailable. Please try again.'), false }
    if (!valid) return fail(res, 403, 'CAPTCHA_REQUIRED', 'Please complete a new security check.'), false
    return true
  }
