import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { json, Router, type ErrorRequestHandler, type Response } from 'express'
import type { catalogDatabase } from './catalogDatabase.js'

type Line = { sku: string; quantity: number }
const lifetime = 30 * 86_400_000
const cookieName = 'ks_guest_test'
const skuPattern = /^KS-[1-9]\d{0,15}-(250g|500g|1kg)$/

export function guestCartStore(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS test_guest_carts (
    token_hash TEXT PRIMARY KEY NOT NULL, expires_at INTEGER NOT NULL, lines TEXT NOT NULL
  ) STRICT`)
  const load = db.prepare('SELECT lines FROM test_guest_carts WHERE token_hash = ? AND expires_at > ?')
  const prune = db.prepare('DELETE FROM test_guest_carts WHERE expires_at <= ?')
  const save = db.prepare(`INSERT INTO test_guest_carts VALUES (?, ?, ?)
    ON CONFLICT(token_hash) DO UPDATE SET expires_at = excluded.expires_at, lines = excluded.lines`)
  return {
    load(token: string) {
      const row = load.get(token, Date.now())
      return row ? JSON.parse(String(row.lines)) as Line[] : undefined
    },
    save(token: string, lines: Line[]) {
      const now = Date.now()
      prune.run(now)
      save.run(token, now + lifetime, JSON.stringify(lines))
    },
  }
}

export function guestCartRoutes(
  catalog: ReturnType<typeof catalogDatabase>,
  fail: (res: Response, status: number, code: string, message: string) => void,
) {
  const router = Router()
  const store = catalog.guestCarts()
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const origin = req.get('Origin')
    if (req.method !== 'GET' && req.method !== 'HEAD' &&
      (req.get('X-Cart-Request') !== '1' || req.get('Sec-Fetch-Site') === 'cross-site' ||
        (origin && origin !== `${req.protocol}://${req.get('host')}`))) {
      return fail(res, 403, 'ORIGIN_DENIED', 'Request unavailable.')
    }
    next()
  })
  router.use(json({ limit: '4kb', inflate: false }))

  router.use((req, res, next) => {
    const token = (req.headers.cookie ?? '').match(/(?:^|;\s*)ks_guest_test=([a-f0-9]{64})(?:;|$)/)?.[1]
    const lines = token ? store.load(createHash('sha256').update(token).digest('hex')) : undefined
    res.locals.cartToken = lines ? token : undefined
    res.locals.cartLines = lines ?? []
    next()
  })

  const productsBySku = () => new Map(catalog.list().flatMap(product =>
    product.variants.map(variant => [variant.sku, { ...variant, inStock: product.inStock }] as const)))
  function reply(res: Response, lines: Line[]) {
    const variants = productsBySku()
    const items = lines.map(line => {
      const unitPricePaise = variants.get(line.sku)?.pricePaise ?? null
      return { ...line, id: line.sku, unitPricePaise, totalPaise: unitPricePaise === null ? null : unitPricePaise * line.quantity }
    })
    res.json({ data: { mode: 'test', currency: 'INR', items,
      subtotalPaise: items.reduce((total, item) => total + (item.totalPaise ?? 0), 0) } })
  }
  function save(res: Response, lines: Line[]) {
    const token: string = res.locals.cartToken ?? randomBytes(32).toString('hex')
    const hash = createHash('sha256').update(token).digest('hex')
    store.save(hash, lines)
    res.cookie(cookieName, token, { httpOnly: true, sameSite: 'strict', path: '/api/v1/cart', maxAge: lifetime })
    reply(res, lines)
  }
  router.get('/', (_req, res) => reply(res, res.locals.cartLines))
  router.post('/items', (req, res) => {
    const { sku, quantity } = req.body ?? {}
    if (typeof sku !== 'string' || Object.keys(req.body).length !== 2 || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100) {
      return fail(res, 400, 'INVALID_ITEM', 'Provide a SKU and a quantity from 1 to 100.')
    }
    const product = productsBySku().get(sku)
    if (!product) return fail(res, 404, 'SKU_NOT_FOUND', 'This item is unavailable.')
    if (!product.inStock) return fail(res, 409, 'STOCK_UNAVAILABLE', 'This item is out of stock.')
    const lines: Line[] = res.locals.cartLines
    const line = lines.find(item => item.sku === sku)
    if ((line?.quantity ?? 0) + quantity > 100 || (!line && lines.length >= 30)) {
      return fail(res, 409, 'CART_LIMIT', 'The cart can contain 30 lines and 100 units per line.')
    }
    if (line) line.quantity += quantity
    else lines.push({ sku, quantity })
    save(res, lines)
  })
  router.patch('/items/:lineId', (req, res) => {
    const { quantity } = req.body ?? {}
    if (!skuPattern.test(req.params.lineId) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100 || Object.keys(req.body).length !== 1) {
      return fail(res, 400, 'INVALID_ITEM', 'Use a valid line ID and a quantity from 1 to 100.')
    }
    const lines: Line[] = res.locals.cartLines
    const line = lines.find(item => item.sku === req.params.lineId)
    if (!line) return fail(res, 404, 'LINE_NOT_FOUND', 'This cart line is unavailable.')
    if (quantity > line.quantity && !productsBySku().get(line.sku)?.inStock) {
      return fail(res, 409, 'STOCK_UNAVAILABLE', 'This item is unavailable.')
    }
    line.quantity = quantity
    save(res, lines)
  })
  router.delete('/items/:lineId', (req, res) => {
    if (!skuPattern.test(req.params.lineId)) return fail(res, 400, 'INVALID_ITEM', 'Use a valid line ID.')
    const lines: Line[] = res.locals.cartLines
    const remaining = lines.filter(item => item.sku !== req.params.lineId)
    if (lines.length === remaining.length) return reply(res, remaining)
    save(res, remaining)
  })
  const bodyError: ErrorRequestHandler = (err, _req, res, next) => {
    if ([400, 413, 415].includes(err.status)) fail(res, err.status, 'INVALID_INPUT', 'Invalid cart request body.')
    else next(err)
  }
  router.use(bodyError)
  return router
}
