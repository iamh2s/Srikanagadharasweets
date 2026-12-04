import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { defaultOfferImages, signatureSweetsOffer, starterComboOffers } from '../shared/catalog.js'

type OfferKind = 'special' | 'combo'
type OfferMedia = { mime: string; bytes: Buffer; cloudUrl?: string }
type OfferRow = {
  id: number
  seed_key: string | null
  kind: OfferKind
  title: string
  description: string
  details: string
  basePricePaise: number | null
  discountPercent: number
  imageId: string | null
  imagePath: string | null
  videoId: string | null
  published: number
}

export type SpecialOffer = {
  id: number
  signature: boolean
  kind: OfferKind
  title: string
  description: string
  details: string
  basePricePaise: number | null
  discountPercent: number
  offerPricePaise: number | null
  discountPaise: number
  imageUrl: string | null
  videoUrl: string | null
  published: boolean
}

export type SpecialOfferInput = {
  kind: OfferKind
  title: string
  description: string
  details: string
  basePricePaise: number | null
  discountPercent: number
  published: boolean
  imageData?: OfferMedia | null
  videoData?: OfferMedia | null
}

export type OfferAudit = { requestId: string }

export type SpecialOfferStore = {
  list(includeDrafts?: boolean): SpecialOffer[] | Promise<SpecialOffer[]>
  get(id: number): SpecialOffer | undefined | Promise<SpecialOffer | undefined>
  create(fields: SpecialOfferInput, actor: string, audit?: OfferAudit): SpecialOffer | undefined | Promise<SpecialOffer | undefined>
  update(id: number, fields: SpecialOfferInput, actor: string, audit?: OfferAudit): SpecialOffer | undefined | Promise<SpecialOffer | undefined>
  archive(id: number, actor: string, audit?: OfferAudit): boolean | Promise<boolean>
  publishedCloudUrl?(id: string): Promise<string | undefined>
  hasPublishedMedia(id: string): boolean | Promise<boolean>
  media(id: string, includeDrafts?: boolean): { mime: string; bytes: Uint8Array } | undefined | Promise<{ mime: string; bytes: Uint8Array } | undefined>
}

const offerFields = new Set([
  'kind', 'title', 'description', 'details', 'basePricePaise',
  'discountPercent', 'published', 'imageData', 'videoData',
])
const imageIdPattern = /^[a-f0-9]{64}$/
const mediaUrl = (id: string | null, published: boolean) =>
  id && imageIdPattern.test(id) ? `/api/v1/${published ? 'special-offer-media' : 'admin/offer-media'}/${id}` : null

async function parseImage(value: unknown): Promise<OfferMedia | null | undefined> {
  if (value === null) return null
  if (typeof value !== 'string' || value.length > 2_796_240) return
  const parsed = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(value)
  if (!parsed) return
  const [, mime, encoded] = parsed
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length < 16 || bytes.length > 2 * 1024 * 1024 || bytes.toString('base64') !== encoded) return
  try {
    const image = sharp(bytes, { limitInputPixels: 20_000_000, failOn: 'warning' })
    const { format, pages } = await image.metadata()
    if ('image/' + format !== mime || (pages ?? 1) > 1) return
    const normalized = await image.autoOrient().resize({
      width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true,
    }).webp({ quality: 86 }).toBuffer()
    return normalized.length <= 2 * 1024 * 1024
      ? { mime: 'image/webp', bytes: normalized }
      : undefined
  } catch {
    return
  }
}

function parseVideo(value: unknown): OfferMedia | null | undefined {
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

export async function parseSpecialOffer(value: unknown): Promise<SpecialOfferInput | undefined> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const body = value as Record<string, unknown>
  if (!Object.keys(body).every(key => offerFields.has(key))) return
  const { kind, title, description, details, basePricePaise, discountPercent, published } = body
  if (kind !== 'special' && kind !== 'combo') return
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 100 || /[\u0000-\u001f\u007f]/.test(title)) return
  if (typeof description !== 'string' || !description.trim() || description.trim().length > 700) return
  if (typeof details !== 'string' || !details.trim() || details.trim().length > 5000) return
  if (basePricePaise !== null && (!Number.isSafeInteger(basePricePaise) || Number(basePricePaise) < 100 || Number(basePricePaise) > 99_999_900)) return
  if (!Number.isSafeInteger(discountPercent) || Number(discountPercent) < 0 || Number(discountPercent) > 90) return
  if (basePricePaise === null && discountPercent !== 0) return
  if (typeof published !== 'boolean') return
  const imageData = Object.hasOwn(body, 'imageData') ? await parseImage(body.imageData) : undefined
  const videoData = Object.hasOwn(body, 'videoData') ? parseVideo(body.videoData) : undefined
  if (Object.hasOwn(body, 'imageData') && imageData === undefined) return
  if (Object.hasOwn(body, 'videoData') && videoData === undefined) return
  return {
    kind, title: title.trim(), description: description.trim(), details: details.trim(),
    basePricePaise: basePricePaise as number | null, discountPercent: Number(discountPercent),
    published, imageData, videoData,
  }
}

export function specialOfferStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS special_offer_media (
      id TEXT PRIMARY KEY NOT NULL,
      mime TEXT NOT NULL,
      bytes BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS special_offers (
      id INTEGER PRIMARY KEY,
      seed_key TEXT UNIQUE,
      kind TEXT NOT NULL CHECK(kind IN ('special','combo')),
      title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 100),
      description TEXT NOT NULL,
      details TEXT NOT NULL,
      base_price_paise INTEGER,
      discount_percent INTEGER NOT NULL DEFAULT 0 CHECK(discount_percent BETWEEN 0 AND 90),
      image_id TEXT,
      image_path TEXT,
      video_id TEXT,
      published INTEGER NOT NULL DEFAULT 0 CHECK(published IN (0,1)),
      archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
      edited_by TEXT
    ) STRICT;
  `)
  const columns = 'id, seed_key, kind, title, description, details, base_price_paise AS basePricePaise, ' +
    'discount_percent AS discountPercent, image_id AS imageId, image_path AS imagePath, ' +
    'video_id AS videoId, published'
  const adminList = db.prepare(`SELECT ${columns} FROM special_offers WHERE archived = 0 ORDER BY kind, id`)
  const publicList = db.prepare(`SELECT ${columns} FROM special_offers WHERE archived = 0 AND published = 1 ORDER BY kind, id`)
  const byId = db.prepare(`SELECT ${columns} FROM special_offers WHERE id = ? AND archived = 0`)
  const insertMedia = db.prepare('INSERT OR IGNORE INTO special_offer_media (id, mime, bytes) VALUES (?, ?, ?)')
  const publishedMedia = db.prepare('SELECT 1 FROM special_offers WHERE archived = 0 AND published = 1 AND (image_id = ? OR video_id = ?) LIMIT 1')
  const findMedia = db.prepare(`SELECT mime, bytes FROM special_offer_media WHERE id = ? AND EXISTS (
    SELECT 1 FROM special_offers WHERE archived = 0 AND (published = 1 OR ? = 1) AND (image_id = ? OR video_id = ?)
  )`)
  const seed = db.prepare(`INSERT INTO special_offers
    (seed_key, kind, title, description, details, base_price_paise, discount_percent, image_path, published)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT(seed_key) DO NOTHING
  `)
  seed.run(
    'signature-sweets',
    'special',
    signatureSweetsOffer.title,
    signatureSweetsOffer.subtitle,
    signatureSweetsOffer.products.join('\n'),
    signatureSweetsOffer.price * 100,
    0,
    defaultOfferImages['signature-sweets'],
  )
  seed.run(
    'custom-combo',
    'combo',
    'Plan a custom combo',
    'Choose a thoughtful mix of sweets for your celebration or gathering.',
    'Share the occasion, number of boxes and sweets you have in mind. We will confirm availability and pricing.',
    null,
    0,
    defaultOfferImages['custom-combo'],
  )
  for (const offer of starterComboOffers) {
    seed.run(
      offer.seedKey,
      'combo',
      offer.title,
      offer.description,
      offer.details,
      offer.basePricePaise,
      offer.discountPercent,
      defaultOfferImages[offer.seedKey],
    )
  }

  const refreshDefaultImage = db.prepare(
    "UPDATE special_offers SET image_path = ? WHERE seed_key = ? AND image_path = '/brand/homegift.webp' AND image_id IS NULL AND archived = 0",
  )
  for (const [seedKey, imagePath] of Object.entries(defaultOfferImages)) refreshDefaultImage.run(imagePath, seedKey)

  const mapOffer = (row: OfferRow): SpecialOffer => {
    const basePricePaise = row.basePricePaise === null ? null : Number(row.basePricePaise)
    const discountPercent = Number(row.discountPercent)
    const offerPricePaise = basePricePaise === null
      ? null
      : Math.round(basePricePaise * (100 - discountPercent) / 100)
    return {
      id: Number(row.id),
      signature: row.seed_key === 'signature-sweets',
      kind: row.kind,
      title: row.title,
      description: row.description,
      details: row.details,
      basePricePaise,
      discountPercent,
      offerPricePaise,
      discountPaise: basePricePaise === null ? 0 : basePricePaise - offerPricePaise!,
      imageUrl: mediaUrl(row.imageId, Boolean(row.published)) ?? row.imagePath,
      videoUrl: mediaUrl(row.videoId, Boolean(row.published)),
      published: row.published === 1,
    }
  }
  const mediaId = (media?: OfferMedia | null) =>
    media ? createHash('sha256').update(media.bytes).digest('hex') : null

  function saveMedia(image?: OfferMedia | null, video?: OfferMedia | null) {
    if (image) insertMedia.run(mediaId(image), image.mime, image.bytes)
    if (video) insertMedia.run(mediaId(video), video.mime, video.bytes)
  }

  function list(includeDrafts = false) {
    const rows = (includeDrafts ? adminList : publicList).all() as unknown as OfferRow[]
    return rows.map(mapOffer)
  }

  function get(id: number) {
    const row = byId.get(id) as unknown as OfferRow | undefined
    return row && mapOffer(row)
  }

  function create(fields: SpecialOfferInput, actor: string) {
    if (fields.published && !fields.imageData) return
    db.exec('BEGIN IMMEDIATE')
    try {
      saveMedia(fields.imageData, fields.videoData)
      const imageId = mediaId(fields.imageData)
      const videoId = mediaId(fields.videoData)
      const result = db.prepare(`INSERT INTO special_offers
        (kind, title, description, details, base_price_paise, discount_percent, image_id, video_id, published, edited_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}`)
        .get(fields.kind, fields.title, fields.description, fields.details, fields.basePricePaise,
          fields.discountPercent, imageId, videoId, Number(fields.published), actor) as unknown as OfferRow
      db.exec('COMMIT')
      return mapOffer(result)
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function update(id: number, fields: SpecialOfferInput, actor: string) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const previous = byId.get(id) as unknown as OfferRow | undefined
      if (!previous) { db.exec('ROLLBACK'); return }
      const imageId = fields.imageData === undefined
        ? previous.imageId
        : mediaId(fields.imageData)
      const imagePath = fields.imageData === undefined
        ? previous.imagePath
        : null
      const videoId = fields.videoData === undefined
        ? previous.videoId
        : mediaId(fields.videoData)
      if (fields.published && !imageId && !imagePath) { db.exec('ROLLBACK'); return }
      saveMedia(fields.imageData, fields.videoData)
      const result = db.prepare(`UPDATE special_offers SET kind = ?, title = ?, description = ?, details = ?,
        base_price_paise = ?, discount_percent = ?, image_id = ?, image_path = ?, video_id = ?, published = ?, edited_by = ?
        WHERE id = ? AND archived = 0 RETURNING ${columns}`)
        .get(fields.kind, fields.title, fields.description, fields.details, fields.basePricePaise,
          fields.discountPercent, imageId, imagePath, videoId, Number(fields.published), actor, id) as unknown as OfferRow | undefined
      db.exec('COMMIT')
      return result && mapOffer(result)
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function archive(id: number, actor: string) {
    return db.prepare('UPDATE special_offers SET archived = 1, published = 0, edited_by = ? WHERE id = ? AND archived = 0')
      .run(actor, id).changes === 1
  }

  function media(id: string, includeDrafts = false) {
    if (!imageIdPattern.test(id)) return
    return findMedia.get(id, Number(includeDrafts), id, id) as { mime: string; bytes: Uint8Array } | undefined
  }

  return { list, get, create, update, archive, media,
    hasPublishedMedia: (id: string) => imageIdPattern.test(id) && Boolean(publishedMedia.get(id, id)),
  }
}
