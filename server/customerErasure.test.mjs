// Customer data deletion, the parts with no database (docs/customer-data-deletion-spec.md §4, §5, test 3, 18 and 20).
// npm run build:api && node --test server/customerErasure.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adminDisplayName, maskEmail, maskPhone, normaliseEmail, normalisePhone, parseIdentifier, scrubbedAddress,
  syncErasureLedger } from './dist/server/infrastructure/customerErasure.js'

test('Gmail folds dots, +tags and googlemail.com on either side; other domains are only lower-cased', () => {
  for (const value of ['J.o.h.n+orders@GoogleMail.com', 'john@gmail.com', ' JOHN+x@gmail.com ', 'j.ohn@googlemail.com']) {
    assert.equal(normaliseEmail(value), 'john@gmail.com')
  }
  assert.notEqual(normaliseEmail('a.b@example.com'), normaliseEmail('ab@example.com'))
  assert.notEqual(normaliseEmail('x+1@example.com'), normaliseEmail('x@example.com'))
  assert.equal(normaliseEmail('A.B@Example.COM'), 'a.b@example.com')
  for (const value of ['not-an-email', '@gmail.com', 'a@', '', null, undefined, 42]) assert.equal(normaliseEmail(value), null)
})

test('phones keep their 10 digits after an optional +91 or 0, and must start with 6 to 9', () => {
  for (const value of ['+919876543210', '09876543210', '9876543210', '+91 98765 43210', '98765-43210']) {
    assert.equal(normalisePhone(value), '9876543210')
  }
  for (const value of ['+15551234567', '5876543210', '919876543210', '+9198765432', '', null, undefined]) {
    assert.equal(normalisePhone(value), null)
  }
})

test('one identifier is an email or a phone, nothing else', () => {
  assert.deepEqual(parseIdentifier(' Priya.R+shop@GMAIL.com '), { kind: 'email', value: 'priyar@gmail.com' })
  assert.deepEqual(parseIdentifier('+91 98765 43210'), { kind: 'phone', value: '9876543210' })
  for (const value of ['', 'priya', '12345', 'x'.repeat(300) + '@example.com', ['a@b.co'], { email: 'a@b.co' }, null]) {
    assert.equal(parseIdentifier(value), null)
  }
})

test('masks show two letters of the mailbox and the last four digits, never more', () => {
  assert.equal(maskEmail('priya@gmail.com'), 'pr***@gmail.com')
  assert.equal(maskEmail('p@x.in'), 'p***@x.in')
  assert.equal(maskEmail(null), null)
  assert.equal(maskPhone('+919876544321'), '******4321')
  assert.equal(maskPhone('9876544321'), '******4321')
  assert.equal(maskPhone(null), null)
})

test('the list names an administrator, never by uid or email (auditor L5)', () => {
  assert.equal(adminDisplayName({ displayName: 'Asha', isOwner: false }), 'Asha')
  assert.equal(adminDisplayName({ displayName: null, isOwner: true }), 'Store owner')
  assert.equal(adminDisplayName({ displayName: null, isOwner: false }), 'Super Admin')
  assert.equal(adminDisplayName({ displayName: '   ', isOwner: false }), 'Super Admin')
  assert.equal(adminDisplayName(undefined), 'Former administrator')
})

test('a scrubbed address keeps state and PIN, and the invoice part only at ₹50,000 or more (I3)', () => {
  const address = { recipient: 'Kavya', contact: '+919000000001', email: 'kavya@example.com', street: '4 Lake Road',
    city: 'Madurai', state: 'Tamil Nadu', pincode: '625001', country: 'IN', giftMessage: 'Happy Diwali' }
  const buyer = { name: 'Priya Raman', street: '12 Car Street', city: 'Chennai', state: 'Tamil Nadu', pin: '600001' }
  assert.deepEqual(scrubbedAddress(address, false, buyer), { erased: true, state: 'Tamil Nadu', pincode: '625001' })
  const delivery = { street: '4 Lake Road', city: 'Madurai', state: 'Tamil Nadu', pincode: '625001' }
  const forBuyer = scrubbedAddress(address, true, buyer)
  assert.deepEqual(forBuyer, { erased: true, state: 'Tamil Nadu', pincode: '625001', invoice: { delivery, buyer } })
  const forReceiver = scrubbedAddress(address, true)
  assert.deepEqual(forReceiver, { erased: true, state: 'Tamil Nadu', pincode: '625001', invoice: { delivery } })
  for (const kept of [forBuyer, forReceiver]) assert.doesNotMatch(JSON.stringify(kept), /Kavya|9000000001|kavya@|Diwali/)
  // Idempotent, so the ledger can re-apply it; a later buyer erasure adds the buyer to a receiver-scrubbed order.
  assert.deepEqual(scrubbedAddress(forBuyer, true, buyer), forBuyer)
  assert.deepEqual(scrubbedAddress(forReceiver, true), forReceiver)
  assert.deepEqual(scrubbedAddress(forReceiver, true, buyer), forBuyer)
})

test('the ledger waiting line names the error class when it has no code, never its message (auditor L-a)', async () => {
  let down = true
  const lines = []
  const redis = { async sMembers() { if (down) { down = false; throw new TypeError('customer:0d6c secret@example.com') } return [] } }
  const db = { customerErasure: { async findMany() { return [] } } }
  assert.equal(await syncErasureLedger(db, redis, line => lines.push(line)), 0)
  assert.deepEqual(lines, ['erasure_ledger waiting TypeError', 'erasure_ledger reapplied=0'])
})
