import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { guestCartStore } from './guestCart.js'
import { testPaymentStore } from './razorpayTest.js'
import { inquiryStore } from './inquiries.js'
import { referenceNotifications } from './referenceNotifications.js'
import { auditStore } from './adminReporting.js'
import { specialOfferStore, type SpecialOfferStore } from './specialOffers.js'
import { catalogProducts, categories } from '../shared/catalog.js'
import { catalogSlug } from '../shared/catalogSlug.js'

export const weights = ['250g', '500g', '1kg'] as const
export type Weight = typeof weights[number]
type Prices = Record<Weight, number>
type ProductImage = { mime: string; bytes: Buffer }
type ProductVideo = { mime: string; bytes: Buffer }
type ProductFields = {
  name: string
  category: string
  pricePaise: Prices
  description?: string
  image?: string
  upload?: ProductImage
  bestSeller?: boolean
  inStock?: boolean
  videoUpload?: ProductVideo | null
}
type ProductRow = { id: number; slug: string; name: string; category: string; description: string; image: string; best_seller: number; in_stock: number; video_id: string | null }
const fieldNames = new Set(['name', 'category', 'pricePaise', 'description', 'image', 'imageData', 'bestSeller', 'inStock', 'videoData'])
const seededBestSellers = new Set([1, 2, 3, 4])
export const imageIdPattern = /^[a-f0-9]{64}$/

function productVideo(value: unknown): ProductVideo | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string' || value.length > 22_369_700) return
  const parsed = /^data:(video\/(?:mp4|webm));base64,([A-Za-z0-9+/=]+)$/.exec(value)
  if (!parsed) return
  const [, mime, encoded] = parsed
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length < 12 || bytes.length > 16 * 1024 * 1024 || bytes.toString('base64') !== encoded) return
  const validSignature = mime === 'video/mp4'
    ? bytes.subarray(4, 8).toString('ascii') === 'ftyp'
    : bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
  return validSignature ? { mime, bytes } : undefined
}

async function productImage(value: unknown): Promise<ProductImage | undefined> {
  if (typeof value !== 'string' || value.length > 2_796_240) return
  const parsed = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(value)
  if (!parsed) return
  const [, mime, encoded] = parsed
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length < 16 || bytes.length > 2 * 1024 * 1024 || bytes.toString('base64') !== encoded) return
  return normalizeProductImage(bytes, mime)
}

export async function normalizeProductImage(bytes: Buffer, mime?: string): Promise<ProductImage | undefined> {
  if (bytes.length < 16 || bytes.length > 2 * 1024 * 1024) return
  try {
    const image = sharp(bytes, { limitInputPixels: 20_000_000, failOn: 'warning' })
    const { format, pages } = await image.metadata()
    if (!format || !['jpeg', 'png', 'webp'].includes(format) || (mime && 'image/' + format !== mime) || (pages ?? 1) > 1) return
    const normalized = await image.autoOrient().resize({
      width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true,
    }).webp({ quality: 86 }).toBuffer()
    if (normalized.length <= 2 * 1024 * 1024) return { mime: 'image/webp', bytes: normalized }
  } catch {
    return
  }
}

function validImageUrl(value: string) {
  if (/^\/products\/[A-Za-z0-9_-]+\.(?:png|jpe?g|webp)$/i.test(value)) return true
  if (/^\/api\/v1\/catalog-images\/[a-f0-9]{64}$/.test(value)) return true
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  } catch { return false }
}

export async function productFields(body: unknown, isCategory = (name: string) => categories.some(item => item.name === name && item.route !== 'gift-boxes')): Promise<ProductFields | undefined> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).every(key => fieldNames.has(key))) return
  const { name, category, pricePaise, description, image, imageData, bestSeller, inStock, videoData } = body as Record<string, unknown>
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(name)) return
  if (typeof category !== 'string' || category.length > 120 || !isCategory(category)) return
  if (!pricePaise || typeof pricePaise !== 'object' || Object.keys(pricePaise).length !== weights.length) return
  const prices = pricePaise as Prices
  if (!weights.every(weight => Number.isSafeInteger(prices[weight]) && prices[weight] >= 100 && prices[weight] <= 99_999_900)) return
  if (description !== undefined && (typeof description !== 'string' || !description.trim() || description.trim().length > 1200)) return
  if (bestSeller !== undefined && typeof bestSeller !== 'boolean') return
  if (inStock !== undefined && typeof inStock !== 'boolean') return
  if (image !== undefined && (typeof image !== 'string' || image.length > 1024 || !validImageUrl(image))) return
  const upload = imageData === undefined ? undefined : await productImage(imageData)
  if (imageData !== undefined && (!upload || image !== undefined)) return
  const videoUpload = videoData === undefined ? undefined : productVideo(videoData)
  if (videoData !== undefined && videoUpload === undefined) return
  if (videoUpload && bestSeller !== true) return
  return { name: name.trim(), category, pricePaise: prices, description: description?.trim(), image, upload, bestSeller, inStock, videoUpload }
}

export function catalogDatabase(path = ':memory:', offerStore?: SpecialOfferStore) {
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE IF NOT EXISTS cloudinary_media (id TEXT PRIMARY KEY, url TEXT NOT NULL) STRICT')
  const setCloudMedia = db.prepare('INSERT OR REPLACE INTO cloudinary_media (id,url) VALUES (?,?)')
  const getCloudMedia = db.prepare('SELECT url FROM cloudinary_media WHERE id = ?')
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS catalog_products (
      id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      image TEXT NOT NULL,
      prices TEXT NOT NULL,
      video_id TEXT,
      edited_by TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS catalog_history (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL,
      actor TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      before_edit TEXT NOT NULL,
      after_edit TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS catalog_images (
      id TEXT PRIMARY KEY NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS catalog_videos (
      id TEXT PRIMARY KEY NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL
    ) STRICT;
    BEGIN IMMEDIATE;
    DROP TRIGGER IF EXISTS catalog_audit;
    CREATE TRIGGER IF NOT EXISTS catalog_audit_v2 AFTER UPDATE ON catalog_products
    WHEN OLD.name <> NEW.name OR OLD.category <> NEW.category OR OLD.prices <> NEW.prices
      OR OLD.image <> NEW.image OR OLD.description <> NEW.description
    BEGIN
      INSERT INTO catalog_history (product_id, actor, changed_at, before_edit, after_edit)
      VALUES (NEW.id, NEW.edited_by, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        json_object('name', OLD.name, 'category', OLD.category, 'pricePaise', json(OLD.prices), 'description', OLD.description, 'image', OLD.image),
        json_object('name', NEW.name, 'category', NEW.category, 'pricePaise', json(NEW.prices), 'description', NEW.description, 'image', NEW.image));
    END;
    COMMIT;
  `)
  try {
    db.exec('BEGIN IMMEDIATE')
    const columns = db.prepare('PRAGMA table_info(catalog_products)').all()
    if (!columns.some(column => column.name === 'archived')) {
      db.exec('ALTER TABLE catalog_products ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
    }
    if (!columns.some(column => column.name === 'best_seller')) {
      db.exec(`ALTER TABLE catalog_products ADD COLUMN best_seller INTEGER NOT NULL DEFAULT 0;
        UPDATE catalog_products SET best_seller = 1 WHERE id IN (1, 2, 3, 4);
      `)
    }
    if (!columns.some(column => column.name === 'video_id')) {
      db.exec('ALTER TABLE catalog_products ADD COLUMN video_id TEXT')
    }
    if (!columns.some(column => column.name === 'in_stock')) {
      db.exec('ALTER TABLE catalog_products ADD COLUMN in_stock INTEGER NOT NULL DEFAULT 1 CHECK (in_stock IN (0, 1))')
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS catalog_stock_audit AFTER UPDATE OF in_stock ON catalog_products
      WHEN OLD.in_stock <> NEW.in_stock
      BEGIN
        INSERT INTO catalog_history (product_id, actor, changed_at, before_edit, after_edit)
        VALUES (NEW.id, NEW.edited_by, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('inStock', OLD.in_stock), json_object('inStock', NEW.in_stock));
      END;`)
    db.exec(`CREATE TRIGGER IF NOT EXISTS catalog_lifecycle AFTER UPDATE ON catalog_products
      WHEN OLD.archived <> NEW.archived OR OLD.best_seller <> NEW.best_seller
      BEGIN
        INSERT INTO catalog_history (product_id, actor, changed_at, before_edit, after_edit)
        VALUES (NEW.id, NEW.edited_by, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('archived', OLD.archived, 'bestSeller', OLD.best_seller),
          json_object('archived', NEW.archived, 'bestSeller', NEW.best_seller));
      END;
    `)
    db.exec(`CREATE TRIGGER IF NOT EXISTS catalog_video_audit AFTER UPDATE OF video_id ON catalog_products
      WHEN OLD.video_id IS NOT NEW.video_id
      BEGIN
        INSERT INTO catalog_history (product_id, actor, changed_at, before_edit, after_edit)
        VALUES (NEW.id, NEW.edited_by, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('videoId', OLD.video_id), json_object('videoId', NEW.video_id));
      END;
    `)
    const seed = db.prepare(`INSERT INTO catalog_products (id, slug, name, category, description, image, prices, best_seller)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
    for (const product of catalogProducts) {
      const prices = Object.fromEntries(weights.map(weight => [weight, Math.round(product.prices[weight] * 100)]))
      seed.run(product.id, catalogSlug(product.name), product.name, product.category, product.description, product.image, JSON.stringify(prices), Number(seededBestSellers.has(product.id)))
    }
    db.exec('COMMIT')
  } catch (error) {
    db.close()
    throw error
  }

  const publicColumns = 'id, slug, name, category, description, image, prices, best_seller, in_stock, video_id'
  const all = db.prepare(`SELECT ${publicColumns} FROM catalog_products WHERE archived = 0 ORDER BY id`)
  const hasImage = db.prepare('SELECT 1 FROM catalog_images WHERE id = ?')
  const hasVideo = db.prepare('SELECT 1 FROM catalog_products WHERE archived = 0 AND video_id = ? LIMIT 1')
  const getImage = db.prepare('SELECT mime, bytes FROM catalog_images WHERE id = ?')
  const getVideo = db.prepare('SELECT mime, bytes FROM catalog_videos WHERE id = ? AND EXISTS (SELECT 1 FROM catalog_products WHERE archived = 0 AND video_id = ?)')
  const storeImage = db.prepare('INSERT OR IGNORE INTO catalog_images VALUES (?, ?, ?)')
  const storeVideo = db.prepare('INSERT OR IGNORE INTO catalog_videos VALUES (?, ?, ?)')
  const exists = db.prepare('SELECT 1 FROM catalog_products WHERE id = ? AND archived = 0')
  const archive = db.prepare('UPDATE catalog_products SET archived = 1, edited_by = ? WHERE id = ? AND archived = 0')
  const create = db.prepare(`INSERT INTO catalog_products (slug, name, category, description, image, prices, best_seller, in_stock, video_id, edited_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(slug) DO NOTHING RETURNING ${publicColumns}`)
  const update = db.prepare(`
    UPDATE catalog_products SET name = ?, category = ?, prices = ?, description = COALESCE(?, description),
      image = COALESCE(?, image), best_seller = COALESCE(?, best_seller), in_stock = COALESCE(?, in_stock),
      video_id = CASE WHEN ? THEN ? ELSE video_id END, edited_by = ? WHERE id = ? AND archived = 0
    RETURNING ${publicColumns}
  `)
  function publicProduct(row: ReturnType<typeof update.get>) {
    if (!row) return
    const { id, slug, name, category, description, image, best_seller, in_stock, video_id } = row as unknown as ProductRow
    const prices = JSON.parse(String(row.prices)) as Prices
    return {
      id, slug, name, category, description, image, bestSeller: best_seller === 1, inStock: in_stock === 1,
      videoUrl: video_id && imageIdPattern.test(video_id) ? '/api/v1/catalog-videos/' + video_id : null,
      categorySlug: catalogSlug(category),
      currency: 'INR',
      variants: weights.map(weight => ({ sku: `KS-${id}-${weight}`, weight, pricePaise: prices[weight] })),
    }
  }
  function saveProduct(fields: ProductFields, apply: (image?: string, videoUrl?: string | null) => ReturnType<typeof publicProduct>) {
    const imageId = fields.upload ? createHash('sha256').update(fields.upload.bytes).digest('hex') : undefined
    const videoId = fields.videoUpload ? createHash('sha256').update(fields.videoUpload.bytes).digest('hex') : undefined
    const videoUrl = fields.videoUpload === undefined
      ? undefined
      : videoId
        ? '/api/v1/catalog-videos/' + videoId
        : null
    if (!fields.upload && !fields.videoUpload) return apply(fields.image, videoUrl)
    db.exec('BEGIN IMMEDIATE')
    try {
      if (fields.upload && imageId) storeImage.run(imageId, fields.upload.mime, fields.upload.bytes)
      if (fields.videoUpload && videoId) storeVideo.run(videoId, fields.videoUpload.mime, fields.videoUpload.bytes)
      const product = apply(imageId ? '/api/v1/catalog-images/' + imageId : fields.image, videoUrl)
      db.exec(product ? 'COMMIT' : 'ROLLBACK')
      return product
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const priceJson = (fields: ProductFields) => JSON.stringify(Object.fromEntries(weights.map(weight => [weight, fields.pricePaise[weight]])))
  const offers = offerStore ?? specialOfferStore(db)
  return {
    guestCarts: () => guestCartStore(db),
    setCloudMedia: (id: string, url: string) => setCloudMedia.run(id, url),
    hasProductMedia: (id: string, kind: 'image' | 'video') => Boolean((kind === 'image' ? hasImage : hasVideo).get(id)),
    cloudMedia: (id: string) => getCloudMedia.get(id)?.url as string | undefined,
    testPayments: () => testPaymentStore(db),
    inquiries: () => inquiryStore(db),
    referenceNotifications: () => referenceNotifications(db),
    audit: () => auditStore(db),
    specialOffers: (): SpecialOfferStore => offers,
    list: () => all.all().map(row => publicProduct(row)!),
    image: (id: string) => getImage.get(id) as { mime: string; bytes: Uint8Array } | undefined,
    video: (id: string) => getVideo.get(id, id) as { mime: string; bytes: Uint8Array } | undefined,
    create: (slug: string, fields: ProductFields, actor: string) => saveProduct(fields, (image, videoUrl) => publicProduct(create.get(
      slug, fields.name, fields.category, fields.description!, image!, priceJson(fields), Number(fields.bestSeller ?? false), Number(fields.inStock ?? true),
      videoUrl ? videoUrl.slice('/api/v1/catalog-videos/'.length) : null, actor,
    ))),
    archive: (id: number, actor: string) => archive.run(actor, id).changes === 1,
    update: (id: number, fields: ProductFields, actor: string) => {
      if (!exists.get(id)) return
      return saveProduct(fields, (image, videoUrl) => publicProduct(update.get(
        fields.name, fields.category, priceJson(fields), fields.description ?? null, image ?? null,
        fields.bestSeller === undefined ? null : Number(fields.bestSeller),
        fields.inStock === undefined ? null : Number(fields.inStock),
        videoUrl === undefined ? 0 : 1,
        videoUrl?.slice('/api/v1/catalog-videos/'.length) ?? null,
        actor, id,
      )))
    },
    close: () => db.close(),
  }
}
