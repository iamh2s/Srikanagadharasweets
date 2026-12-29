import { Router, json, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import type { Prisma, PrismaClient } from '../generated/prisma/client.js'
import { recentAdminAuth } from '../security/identity.js'
import { adminFailure, recordAction, strongId } from './adminCatalog.js'
import { canonicalGmail } from '../inquiries.js'

export const gmail = z.string().trim().toLowerCase().pipe(z.email().max(254).refine(value => value.endsWith('@gmail.com') && !value.startsWith('+')))
const lifetime = 24 * 60 * 60_000
const pendingLimit = 10
// Audit actor of the one-time startup owner UID repair, which has no administrator UID of its own.
export const ownerRepairActor = 'startup-owner-repair'
// Gmail ignores case, dots and +tags, so these spellings reach the same mailbox. The domain stays in the key (audit R-1).
export { canonicalGmail }
const invitationInput = z.strictObject({ email: gmail })
const stateInput = z.strictObject({ action: z.enum(['revoke', 'restore']) })
export const normaliseAdminEmail = (email?: string) => gmail.safeParse(email).data

export type GoogleAdministrator = { uid: string; email: string; displayName?: string; photoUrl?: string }
export type GoogleDirectory = {
  byEmail: (email: string) => Promise<GoogleAdministrator | 'ineligible' | null>
  byUid: (uid: string) => Promise<GoogleAdministrator | 'ineligible' | null>
}

async function lockAdminChanges(tx: Prisma.TransactionClient) {
  // Serialize invitation acceptance, revocation, restoration and the acting administrator check.
  await tx.$executeRaw`LOCK TABLE "Administrator" IN SHARE ROW EXCLUSIVE MODE`
}

const pendingInvitations = (tx: Prisma.TransactionClient, now: Date) =>
  tx.adminInvitation.findMany({ where: { acceptedAt: null, revokedAt: null, expiresAt: { gt: now } } })

// Only the owner manages access (audit M-2); other Super Admins keep their other admin powers.
async function currentOwner(tx: Prisma.TransactionClient, res: Response): Promise<Change | undefined> {
  if (!recentAdminAuth(res.locals.adminAuthTime)) return 'denied'
  const actor = await tx.administrator.findUnique({ where: { firebaseUid: res.locals.adminUid },
    select: { active: true, revokedAt: true, role: true, sessionVersion: true, isOwner: true } })
  if (!actor?.active || actor.revokedAt || actor.role !== 'SUPER_ADMIN' || actor.sessionVersion !== res.locals.adminSessionVersion) return 'denied'
  return actor.isOwner ? undefined : 'owner'
}

type Change = 'ok' | 'duplicate' | 'denied' | 'missing' | 'protected' | 'ineligible' | 'limit' | 'owner'
function reply(res: Response, result: Change, created = false) {
  switch (result) {
    case 'ok': return created ? res.status(201).json({ data: { status: 'Pending' } }) : res.sendStatus(204)
    case 'duplicate': return adminFailure(res, 409, 'ADMIN_ALREADY_EXISTS', 'An administrator or invitation already uses this account.')
    case 'denied': return adminFailure(res, 403, 'RECENT_ADMIN_AUTH_REQUIRED', 'Sign in again before changing administrator access.')
    case 'missing': return adminFailure(res, 404, 'NOT_FOUND', 'The administrator or invitation is unavailable.')
    case 'protected': return adminFailure(res, 403, 'ADMIN_PROTECTED', 'Access for this administrator is protected.')
    case 'ineligible': return adminFailure(res, 409, 'ADMIN_IDENTITY_UNAVAILABLE', 'This account cannot be invited or restored.')
    case 'limit': return adminFailure(res, 409, 'ADMIN_INVITATION_LIMIT', pendingLimit + ' invitations are already pending. Revoke one, or wait for one to be accepted or expire, before sending another.')
    case 'owner': return adminFailure(res, 403, 'OWNER_REQUIRED', 'Only the store owner can change administrator access.')
  }
}

export async function acceptAdminInvitation(db: PrismaClient, identity: GoogleAdministrator, requestId: string, authTime: number) {
  if (!recentAdminAuth(authTime)) return false
  return db.$transaction(async tx => {
    await lockAdminChanges(tx)
    const now = new Date()
    const prior = await tx.administrator.findUnique({ where: { firebaseUid: identity.uid } })
    // A second verified sign-in may arrive after an earlier request consumed the invitation.
    if (prior) return prior.active && !prior.revokedAt && prior.role === 'SUPER_ADMIN'
    const invite = (await pendingInvitations(tx, now)).find(entry => canonicalGmail(entry.email) === canonicalGmail(identity.email))
    if (!invite || Math.floor(invite.createdAt.getTime() / 1000) > authTime ||
        (invite.expectedUid && invite.expectedUid !== identity.uid)) return false
    const inviter = await tx.administrator.findUnique({ where: { firebaseUid: invite.invitedBy },
      select: { active: true, revokedAt: true, role: true, isOwner: true } })
    // Only the owner invites (audit M2-1), so a row another administrator inserted is never accepted.
    if (!inviter?.isOwner || !inviter.active || inviter.revokedAt || inviter.role !== 'SUPER_ADMIN') return false
    const consumed = await tx.adminInvitation.updateMany({
      where: { id: invite.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
      data: { acceptedAt: now, expectedUid: identity.uid },
    })
    if (!consumed.count) return false
    const admin = await tx.administrator.create({ data: {
      firebaseUid: identity.uid, email: identity.email, displayName: identity.displayName,
      photoUrl: identity.photoUrl, addedBy: invite.invitedBy,
    }, select: { id: true } })
    await tx.adminAuditEvent.create({ data: {
      actor: identity.uid, action: 'Administrator invitation accepted', reference: String(admin.id), requestId,
    } })
    return true
  })
}

// Owner-only routes: after adminOnly, any other Super Admin gets 403 OWNER_REQUIRED.
export const ownerOnly = (db: PrismaClient, message = 'Only the store owner can change administrator access.') =>
  async (_req: Request, res: Response, next: NextFunction) => {
    const actor = await db.administrator.findUnique({ where: { firebaseUid: res.locals.adminUid }, select: { isOwner: true } })
    if (actor?.isOwner) return next()
    adminFailure(res, 403, 'OWNER_REQUIRED', message)
  }

export function superAdminRoutes(db: PrismaClient, directory: GoogleDirectory) {
  const router = Router()
  const body = json({ limit: '1kb', inflate: false })
  const requireRecent = (res: Response) => {
    if (recentAdminAuth(res.locals.adminAuthTime)) return true
    reply(res, 'denied')
    return false
  }
  // Early refusal keeps non-owners away from directory lookups; the transaction re-checks.
  const owner = ownerOnly(db)

  router.get('/administrators', async (_req, res) => {
    const [admins, invitations, audit] = await Promise.all([
      db.administrator.findMany({ orderBy: [{ isOwner: 'desc' }, { id: 'asc' }] }),
      db.adminInvitation.findMany({ orderBy: { createdAt: 'desc' } }),
      db.adminAuditEvent.findMany({ where: { action: { startsWith: 'Administrator ' } },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }], take: 50 }),
    ])
    const owner = admins.find(admin => admin.isOwner && !admin.email)
    const lookup = owner ? await directory.byUid(owner.firebaseUid).catch(() => null) : null
    const ownerProfile = lookup && lookup !== 'ineligible' && lookup.uid === owner?.firebaseUid ? lookup : null
    const labels = new Map(admins.map(admin => [admin.firebaseUid,
      admin.displayName || admin.email || (admin.isOwner ? ownerProfile?.displayName || ownerProfile?.email || 'Store owner' : 'Super Admin')]))
    const subjects = new Map([
      ...admins.map(admin => [String(admin.id), labels.get(admin.firebaseUid)] as const),
      ...invitations.map(invite => [invite.id, invite.email] as const),
    ])
    const label = (uid: string | null) => uid ? labels.get(uid) ?? (uid === ownerRepairActor ? 'Startup owner repair' : 'Super Admin') : 'Bootstrap'
    res.json({ data: {
      canManage: admins.some(admin => admin.isOwner && admin.firebaseUid === res.locals.adminUid),
      accounts: admins.map(admin => ({
        id: String(admin.id), kind: 'account', email: admin.email ?? (admin.isOwner ? ownerProfile?.email : null), name: labels.get(admin.firebaseUid),
        photoUrl: admin.photoUrl ?? (admin.isOwner ? ownerProfile?.photoUrl : undefined), role: admin.isOwner ? 'Owner' : 'Super Admin', protected: admin.isOwner || admin.firebaseUid === res.locals.adminUid,
        status: admin.active && !admin.revokedAt ? 'Active' : 'Revoked',
        addedBy: label(admin.addedBy), createdAt: admin.createdAt, lastLoginAt: admin.lastLoginAt,
      })),
      invitations: invitations.filter(invite => !invite.acceptedAt).map(invite => ({
        id: invite.id, kind: 'invitation', email: invite.email, role: 'Super Admin',
        status: invite.revokedAt ? 'Revoked' : invite.expiresAt.getTime() <= Date.now() ? 'Expired' : 'Pending',
        addedBy: label(invite.invitedBy), createdAt: invite.createdAt, expiresAt: invite.expiresAt,
      })),
      audit: audit.map(event => ({ id: event.id, action: event.action, actor: label(event.actor), subject: event.reference ? subjects.get(event.reference) : undefined, occurredAt: event.occurredAt })),
    } })
  })

  router.post('/administrators', body, owner, async (req, res) => {
    const input = invitationInput.safeParse(req.body)
    if (!input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Enter a valid Gmail address.')
    if (!requireRecent(res)) return
    const { email } = input.data
    const existing = await directory.byEmail(email)
    if (existing === 'ineligible') return reply(res, 'ineligible')
    const uid = existing?.uid
    const result = await db.$transaction(async (tx): Promise<Change> => {
      await lockAdminChanges(tx)
      const refused = await currentOwner(tx, res)
      if (refused) return refused
      const mailbox = canonicalGmail(email)
      const [admins, invitations] = await Promise.all([
        tx.administrator.findMany({ select: { email: true, firebaseUid: true } }),
        tx.adminInvitation.findMany({ select: { email: true, expectedUid: true } }),
      ])
      if (admins.some(admin => (admin.email && canonicalGmail(admin.email) === mailbox) || (uid && admin.firebaseUid === uid)) ||
          invitations.some(invite => canonicalGmail(invite.email) === mailbox || (uid && invite.expectedUid === uid))) return 'duplicate'
      if ((await pendingInvitations(tx, new Date())).length >= pendingLimit) return 'limit'
      const invite = await tx.adminInvitation.create({ data: {
        email, expectedUid: uid, invitedBy: res.locals.adminUid, expiresAt: new Date(Date.now() + lifetime),
      } })
      await recordAction(tx, res, 'Administrator invited', invite.id)
      return 'ok'
    })
    return reply(res, result, true)
  })

  router.patch('/administrators/account/:id', body, owner, async (req, res) => {
    const id = strongId.safeParse(req.params.id)
    const input = stateInput.safeParse(req.body)
    if (!id.success || !input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Check the administrator action.')
    if (!requireRecent(res)) return
    const restore = input.data.action === 'restore'
    const target = await db.administrator.findUnique({ where: { id: id.data } })
    if (!target) return reply(res, 'missing')
    if (target.isOwner || target.firebaseUid === res.locals.adminUid) return reply(res, 'protected')
    if (restore) {
      const account = await directory.byUid(target.firebaseUid)
      if (!account || account === 'ineligible' || account.email !== target.email) return reply(res, 'ineligible')
    }
    const result = await db.$transaction(async (tx): Promise<Change> => {
      await lockAdminChanges(tx)
      const refused = await currentOwner(tx, res)
      if (refused) return refused
      const now = new Date()
      const changed = await tx.administrator.updateMany({
        where: { id: target.id, firebaseUid: target.firebaseUid, isOwner: false, active: !restore, sessionVersion: target.sessionVersion },
        data: { active: restore, revokedAt: restore ? null : now, authNotBefore: now, sessionVersion: { increment: 1 } },
      })
      if (!changed.count) return 'missing'
      // Invitations sent by a revoked administrator must not outlive their access.
      if (!restore) {
        const stranded = await tx.adminInvitation.findMany({ where: { invitedBy: target.firebaseUid, acceptedAt: null, revokedAt: null }, select: { id: true } })
        await tx.adminInvitation.updateMany({ where: { id: { in: stranded.map(invite => invite.id) } }, data: { revokedAt: now } })
        for (const invite of stranded) await recordAction(tx, res, 'Administrator invitation revoked', invite.id)
      }
      await recordAction(tx, res, restore ? 'Administrator access restored' : 'Administrator access revoked', String(target.id))
      return 'ok'
    })
    return reply(res, result)
  })

  router.patch('/administrators/invitation/:id', body, owner, async (req, res) => {
    const id = z.uuid().safeParse(req.params.id)
    const input = stateInput.safeParse(req.body)
    if (!id.success || !input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Check the invitation action.')
    if (!requireRecent(res)) return
    const restore = input.data.action === 'restore'
    const result = await db.$transaction(async (tx): Promise<Change> => {
      await lockAdminChanges(tx)
      const refused = await currentOwner(tx, res)
      if (refused) return refused
      const now = new Date()
      const invite = await tx.adminInvitation.findUnique({ where: { id: id.data } })
      if (!invite || invite.acceptedAt || (restore ? !invite.revokedAt && invite.expiresAt > now : !!invite.revokedAt)) return 'missing'
      if (restore && (await pendingInvitations(tx, now)).length >= pendingLimit) return 'limit'
      await tx.adminInvitation.update({
        where: { id: invite.id },
        data: restore ? { revokedAt: null, createdAt: now, expiresAt: new Date(now.getTime() + lifetime), invitedBy: res.locals.adminUid } : { revokedAt: now },
      })
      await recordAction(tx, res, restore ? 'Administrator invitation reissued' : 'Administrator invitation revoked', invite.id)
      return 'ok'
    })
    return reply(res, result)
  })
  return router
}
