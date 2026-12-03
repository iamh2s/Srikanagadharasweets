import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { test } from 'node:test'
import { encodeCBOR } from '@levischuck/tiny-cbor'
import { adminPasskeys, passkeyGrantKey } from './dist/server/security/adminPasskeys.js'

const sha = value => createHash('sha256').update(value).digest()
const origin = 'https://store.example.test'
const rpID = new URL(origin).hostname
const uid = 'verified-owner-fixture'
const idToken = 'google-token-fixture'
const b64 = bytes => Buffer.from(bytes).toString('base64url')

test('WebAuthn requires operator approval, validates signatures and uses each challenge once', async () => {
  const records = new Map()
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  const cose = Buffer.from(encodeCBOR(new Map([[1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]])))
  const rawId = randomBytes(32)
  const id = b64(rawId)
  let credential
  const table = {
    async findMany() { return credential?.revokedAt === null ? [{ id }] : [] },
    async findFirst({ where }) { return credential?.revokedAt === null && where.id === id && where.adminUid === uid ? credential : null },
    async createMany({ data }) { credential = { ...data[0], revokedAt: null }; return { count: 1 } },
    async updateMany({ where, data }) {
      if (credential.revokedAt || credential.counter !== where.counter) return { count: 0 }
      credential.counter = data.counter
      return { count: 1 }
    },
  }
  const db = {
    adminPasskey: table,
    administrator: { async findUniqueOrThrow() { return { passkeyEpoch: 0 } }, async updateMany() { return { count: 1 } } },
    async $transaction(fn) { return fn(this) },
  }
  const services = adminPasskeys(db, {
    async set(key, value) { records.set(key, value) },
    async consume(key) { const value = records.get(key); records.delete(key); return value ?? null },
  }, origin)
  const grant = randomBytes(32).toString('hex')
  const base = { id, rawId: id, type: 'public-key', clientExtensionResults: {} }
  const client = (type, challenge, clientOrigin = origin) => Buffer.from(JSON.stringify({ type, challenge, origin: clientOrigin }))
  assert.equal(await services.begin(uid, idToken, grant), null)
  records.set(passkeyGrantKey(uid, origin, sha(grant).toString('hex')), '0')
  const registration = await services.begin(uid, idToken, grant)
  assert.equal(registration.options.authenticatorSelection.userVerification, 'required')
  assert.equal(await services.begin(uid, idToken, grant), null)
  const registrationData = Buffer.concat([sha(rpID), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, rawId.length]), rawId, cose])
  const attestation = encodeCBOR(new Map([['fmt', 'none'], ['authData', registrationData], ['attStmt', new Map()]]))
  assert.deepEqual(await services.finish(uid, idToken, registration.ceremony, {
    ...base, response: { clientDataJSON: b64(client('webauthn.create', registration.options.challenge)), attestationObject: b64(attestation) },
  }), { enrolled: true })
  function assertion(challenge, { flags = 5, clientOrigin = origin, rp = rpID, count = 1, forged = false } = {}) {
    const counter = Buffer.alloc(4)
    counter.writeUInt32BE(count)
    const data = Buffer.concat([sha(rp), Buffer.from([flags]), counter])
    const clientData = client('webauthn.get', challenge, clientOrigin)
    const signature = forged ? randomBytes(64) : sign('sha256', Buffer.concat([data, sha(clientData)]), privateKey)
    return { ...base, response: { authenticatorData: b64(data), clientDataJSON: b64(clientData), signature: b64(signature) } }
  }
  for (const caseOptions of [{ flags: 1 }, { clientOrigin: 'https://other.example.test' }, { rp: 'other.example.test' }, { forged: true }]) {
    const { ceremony, options } = await services.begin(uid, idToken)
    assert.equal(await services.finish(uid, idToken, ceremony, assertion(options.challenge, caseOptions)), null)
    assert.equal(await services.finish(uid, idToken, ceremony, assertion(options.challenge)), null)
  }
  const wrongToken = await services.begin(uid, idToken)
  assert.equal(await services.finish(uid, 'different-google-token', wrongToken.ceremony, assertion(wrongToken.options.challenge)), null)
  const login = await services.begin(uid, idToken)
  assert.deepEqual(await services.finish(uid, idToken, login.ceremony, assertion(login.options.challenge)), { credentialId: id })
  assert.equal(await services.finish(uid, idToken, login.ceremony, assertion(login.options.challenge)), null)
  const repeatedCounter = await services.begin(uid, idToken)
  assert.equal(await services.finish(uid, idToken, repeatedCounter.ceremony, assertion(repeatedCounter.options.challenge)), null)
  const revoked = await services.begin(uid, idToken)
  credential.revokedAt = new Date()
  assert.equal(await services.finish(uid, idToken, revoked.ceremony, assertion(revoked.options.challenge, { count: 2 })), null)
  assert.equal(await services.active(uid, id), false)
})
