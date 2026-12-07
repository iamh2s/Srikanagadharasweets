import { Router, json, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { ANNOUNCEMENT_LIMITS, defaultAnnouncements } from '../../shared/announcements.js'
import { type PrismaClient } from '../generated/prisma/client.js'
import { adminFailure, recheckAdmin, recordAction } from './adminCatalog.js'

// The storefront announcement bar (docs/announcement-bar-spec.md): one saved row, or the shared defaults.
export type Announcements = { messages: string[], version: number, updatedAt: Date | null }
export type AnnouncementSource = { read(): Promise<Announcements> }

// The same rules as the storefront's src/data/announcementClient.ts, so a list the server saves is never discarded there:
// trimmed, 1 to 90 code points, no control characters or U+2028/U+2029. Lone surrogates are refused too (PostgreSQL
// cannot store them, so they never reach a storefront).
const message = z.string()
  .transform(text => text.trim())
  .refine(text => { const length = [...text].length; return length >= 1 && length <= ANNOUNCEMENT_LIMITS.maxLength })
  .refine(text => !/[\p{Cc}\u2028\u2029\p{Cs}]/u.test(text))
const messages = z.array(message).min(1).max(ANNOUNCEMENT_LIMITS.maxMessages)
// A save writes version + 1 into an INTEGER column, so the top accepted version is 2^31 - 2 (audit R6-1).
export const announcementInput = z.strictObject({ messages, version: z.number().int().min(0).max(2_147_483_646) })

const defaults = (): Announcements => ({ messages: [...defaultAnnouncements], version: 0, updatedAt: null })

export function announcementStore(db: PrismaClient) {
  async function read(): Promise<Announcements> {
    const row = await db.announcementBar.findUnique({ where: { id: 1 } })
    if (!row) return defaults()
    // A row only our validated save wrote; if it were ever unreadable, show the defaults but keep its version for the next save.
    const saved = messages.safeParse(row.messages)
    return { messages: saved.success ? saved.data : [...defaultAnnouncements], version: row.version, updatedAt: row.updatedAt }
  }
  // The version is the edit check: a first save inserts version 1, a later save must name the saved version. A racing
  // first save hits the primary key and a stale version changes no row; both return null and change nothing.
  async function save(next: string[], version: number, res: Response): Promise<Announcements | null> {
    try {
      return await db.$transaction(async tx => {
        const data = { messages: next, updatedBy: res.locals.adminUid as string }
        if (version === 0) await tx.announcementBar.create({ data: { id: 1, version: 1, ...data } })
        else if ((await tx.announcementBar.updateMany({ where: { id: 1, version }, data: { ...data, version: version + 1 } })).count !== 1) {
          return null
        }
        await recordAction(tx, res, 'Announcement bar saved', undefined, next.length + ' messages, version ' + (version + 1))
        const row = await tx.announcementBar.findUniqueOrThrow({ where: { id: 1 } })
        return { messages: next, version: row.version, updatedAt: row.updatedAt }
      })
    } catch (error) {
      if (version === 0 && (error as { code?: string })?.code === 'P2002') return null
      throw error
    }
  }
  return { read, save }
}

const describe = (state: Announcements) => ({ messages: state.messages, version: state.version, updatedAt: state.updatedAt?.toISOString() ?? null })

// Mounted inside postgresAdminRoutes, after its noStore and adminOnly (session, origin and CSRF checks).
export function announcementAdminRoutes(store: ReturnType<typeof announcementStore>, adminOnly: RequestHandler) {
  const router = Router()
  router.get('/announcements', async (_req, res) => res.json({ data: describe(await store.read()) }))
  router.put('/announcements', json({ limit: '4kb', inflate: false }), async (req, res) => {
    const input = announcementInput.safeParse(req.body)
    if (!input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use 1 to 8 messages of 1 to 90 characters, without line breaks.')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const saved = await store.save(input.data.messages, input.data.version, res)
    if (!saved) return adminFailure(res, 409, 'ANNOUNCEMENTS_CHANGED', 'Someone else changed the messages. Reload them before saving.')
    res.json({ data: describe(saved) })
  })
  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    const status = (error as { status?: number })?.status
    if (status === 400 || status === 413 || status === 415) return adminFailure(res, status, 'INVALID_INPUT', 'Check the messages.')
    next(error)
  }
  router.use('/announcements', handleBody)
  return router
}

// Public: the saved messages only, never who saved them. Without a database (preview mode) it serves the defaults.
export function publicAnnouncements(source?: AnnouncementSource): RequestHandler {
  return async (_req, res) => {
    const { messages: list } = source ? await source.read() : defaults()
    res.set('Cache-Control', 'public, max-age=60').json({ data: { messages: list } })
  }
}
