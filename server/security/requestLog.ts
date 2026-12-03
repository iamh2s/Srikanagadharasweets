import type { Request, Response } from 'express'

// All router mounts in this service use literal paths. Log only registered templates.
const mounts = new Set(['', '/api', '/api/v1', '/api/v1/admin', '/api/v1/auth', '/api/v1/orders',
  '/api/v1/cart', '/api/v1/inquiries', '/api/v1/locations', '/api/v1/admin/refunds'])
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

export function logRequest(req: Request, res: Response) {
  const start = performance.now()
  res.once('close', () => {
    const template = req.route?.path
    const route = typeof template === 'string' && mounts.has(req.baseUrl)
      ? req.baseUrl + template : 'middleware'
    const status = res.writableFinished ? res.statusCode : 499
    const level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO'
    const write = level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.info
    write(JSON.stringify({ event: 'http_request', level, requestId: res.locals.requestId,
      method: methods.has(req.method) ? req.method : 'OTHER', route, status,
      durationMs: Math.round((performance.now() - start) * 10) / 10 }))
  })
}
