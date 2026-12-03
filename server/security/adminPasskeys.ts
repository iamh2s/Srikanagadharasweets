import { createHash, randomBytes } from 'node:crypto'
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import type { PrismaClient } from '../generated/prisma/client.js'

type Challenge = { challenge: string; registration: boolean; tokenHash: string; epoch: number }
type Store = {
  set: (key: string, value: string, ttl: number) => Promise<void>
  consume: (key: string) => Promise<string | null>
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
export const passkeyGrantKey = (uid: string, origin: string, code: string) =>
  'sks:passkey:grant:' + hash(JSON.stringify([uid, origin, code]))

export function adminPasskeys(db: PrismaClient, store: Store, origin: string) {
  const rpID = new URL(origin).hostname
  const key = (uid: string, ceremony: string) => 'sks:passkey:challenge:' + hash(JSON.stringify([origin, uid, ceremony]))
  const active = (adminUid: string) => ({ adminUid, revokedAt: null })
  return {
    async begin(uid: string, idToken: string, grant?: string) {
      const credentials = await db.adminPasskey.findMany({ where: active(uid), select: { id: true } })
      const registration = Boolean(grant)
      const owner = await db.administrator.findUniqueOrThrow({ where: { firebaseUid: uid }, select: { passkeyEpoch: true } })
      if (grant && await store.consume(passkeyGrantKey(uid, origin, hash(grant))) !== String(owner.passkeyEpoch)) return null
      if (!registration && !credentials.length) return null
      const options = registration
        ? await generateRegistrationOptions({
          rpName: 'Sri Kanagadhara Sweets', rpID, userName: 'Super Admin',
          userID: createHash('sha256').update(uid).digest(),
          attestationType: 'none', excludeCredentials: credentials,
          authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
        })
        : await generateAuthenticationOptions({ rpID, userVerification: 'required', allowCredentials: credentials })
      const ceremony = randomBytes(32).toString('hex')
      const challenge: Challenge = { challenge: options.challenge, registration, tokenHash: hash(idToken), epoch: owner.passkeyEpoch }
      await store.set(key(uid, ceremony), JSON.stringify(challenge), 180)
      return { ceremony, registration, options }
    },
    async finish(uid: string, idToken: string, ceremony: string, response: unknown) {
      const raw = await store.consume(key(uid, ceremony))
      if (!raw) return null
      const state = JSON.parse(raw) as Challenge
      if (state.tokenHash !== hash(idToken) || !response || typeof response !== 'object' ||
          !('id' in response) || typeof response.id !== 'string') return null
      const expectations = { expectedChallenge: state.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }
      if (state.registration) {
        const result = await verifyRegistrationResponse({ ...expectations, response: response as RegistrationResponseJSON }).catch(() => null)
        const credential = result?.verified ? result.registrationInfo?.credential : undefined
        if (!credential) return null
        const created = await db.$transaction(async tx => {
          const owner = await tx.administrator.updateMany({
            where: { firebaseUid: uid, passkeyEpoch: state.epoch, active: true, revokedAt: null, role: 'SUPER_ADMIN' },
            data: { passkeyEpoch: { increment: 0 } },
          })
          if (owner.count !== 1) return false
          const result = await tx.adminPasskey.createMany({
            data: [{ id: credential.id, adminUid: uid, counter: BigInt(credential.counter), publicKey: Buffer.from(credential.publicKey) }],
            skipDuplicates: true,
          })
          return result.count === 1
        })
        return created ? { enrolled: true as const } : null
      }
      const credential = await db.adminPasskey.findFirst({ where: { id: response.id, ...active(uid) } })
      if (!credential) return null
      const result = await verifyAuthenticationResponse({
        ...expectations, response: response as AuthenticationResponseJSON,
        credential: { id: credential.id, publicKey: new Uint8Array(credential.publicKey), counter: Number(credential.counter) },
      }).catch(() => null)
      if (!result?.verified) return null
      const { count } = await db.adminPasskey.updateMany({
        where: { id: credential.id, ...active(uid), counter: credential.counter },
        data: { counter: BigInt(result.authenticationInfo.newCounter) },
      })
      return count === 1 ? { credentialId: credential.id } : null
    },
    async active(uid: string, id: string) {
      return Boolean(await db.adminPasskey.findFirst({ where: { id, ...active(uid) }, select: { id: true } }))
    },
  }
}
