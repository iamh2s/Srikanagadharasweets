import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deliveryZoneIds, zoneFor, zoneOpen } from './dist/server/deliveryZones.js'

// docs/delivery-charges-spec.md: the longest matching PIN prefix picks the zone; no match means no delivery.
test('every band and edge PIN maps to the zone the spec names', () => {
  const expected = {
    local: ['635802', '635751', '635851', '635810', '635701'],
    'tamil-nadu': ['632001', '635601', '635109', '600001', '605001', '609602', '641001'],
    south: ['560001', '682001', '500001', '533464', '673310', '695001'],
    india: ['110001', '400001', '226001', '302001', '700001', '800001', '751001'],
    far: ['682551', '737101', '744101', '781001', '790001', '799001', '190001', '194101', '180001'],
  }
  for (const [zone, pins] of Object.entries(expected)) {
    for (const pin of pins) assert.equal(zoneFor(pin), zone, pin)
  }
  assert.deepEqual(Object.keys(expected), [...deliveryZoneIds])
  for (const pin of ['999999', '900001', '650001', '660001', '60001', '0600001', '000000', ' 635802', '635802 ', '６３５８０２']) {
    assert.equal(zoneFor(pin), undefined, JSON.stringify(pin))
  }
})

test('a zone is open only with a charge, and outside local only with both day counts', () => {
  assert.equal(zoneOpen({ id: 'local', chargePaise: 0, minDays: null, maxDays: null }), true)
  assert.equal(zoneOpen({ id: 'local', chargePaise: null, minDays: null, maxDays: null }), false)
  assert.equal(zoneOpen({ id: 'south', chargePaise: 9000, minDays: 2, maxDays: 4 }), true)
  assert.equal(zoneOpen({ id: 'south', chargePaise: 9000, minDays: null, maxDays: null }), false)
  assert.equal(zoneOpen({ id: 'south', chargePaise: 9000, minDays: 2, maxDays: null }), false)
  assert.equal(zoneOpen({ id: 'far', chargePaise: null, minDays: 3, maxDays: 6 }), false)
})

// 2026-12-10 10:00 IST, a Thursday: the earliest date is Friday 11 December.
const instant = Date.parse('2026-12-10T04:30:00Z')
const local = { id: 'local', mode: 'FIXED', chargePaise: 4000, minDays: null, maxDays: null }
const south = { id: 'south', mode: 'FIXED', chargePaise: 12000, minDays: 2, maxDays: 4 }

test('local keeps the timed slots; other zones dispatch on the date and give the expected window', async () => {
  const { zoneSlots } = await import('./dist/server/delivery.js')
  assert.deepEqual(zoneSlots(local, '2026-12-11', instant).slots.map(slot => slot.id), ['morning', 'afternoon'])
  assert.deepEqual(zoneSlots(south, '2026-12-11', instant).slots,
    [{ id: 'dispatch', date: '2026-12-11', expectedFrom: '2026-12-13', expectedTo: '2026-12-15' }])
  assert.equal(zoneSlots(south, '2026-12-10', instant).earliestDate, '2026-12-11')
  for (const date of ['2026-12-10', '2026-12-13', '2027-02-01']) assert.deepEqual(zoneSlots(south, date, instant).slots, [], date)
})

test('a quote comes only from an open zone and a slot that fits it', async () => {
  const { deliveryQuote } = await import('./dist/server/delivery.js')
  assert.deepEqual(deliveryQuote(south, '2026-12-11', 'dispatch', instant),
    { zone: 'south', chargePaise: 12000, minDays: 2, maxDays: 4, slotId: 'dispatch', awaitsQuote: false })
  assert.deepEqual(deliveryQuote(local, '2026-12-11', 'afternoon', instant),
    { zone: 'local', chargePaise: 4000, minDays: null, maxDays: null, slotId: 'afternoon', awaitsQuote: false })
  assert.deepEqual(deliveryQuote({ ...local, chargePaise: 0 }, '2026-12-11', 'morning', instant).chargePaise, 0)
  for (const [zone, slot] of [[undefined, 'morning'], [{ ...local, mode: 'CLOSED', chargePaise: null }, 'morning'], [{ ...south, maxDays: null }, 'dispatch']]) {
    assert.deepEqual(deliveryQuote(zone, '2026-12-11', slot, instant), { error: 'DELIVERY_UNAVAILABLE' })
  }
  for (const [zone, slot, date] of [[south, 'morning', '2026-12-11'], [local, 'dispatch', '2026-12-11'], [south, 'dispatch', '2026-12-13']]) {
    assert.deepEqual(deliveryQuote(zone, date, slot, instant), { error: 'SLOT_UNAVAILABLE' }, slot + ' ' + date)
  }
})

// docs/delivery-quotes-spec.md §1, §2: any zone may be QUOTE, local included; it has one "quote" slot and no timed slots.
test('a QUOTE zone prices the order at 0 on the quote slot only, under the R15 date rule', async () => {
  const { deliveryQuote, quoteSlots } = await import('./dist/server/delivery.js')
  for (const zone of [{ ...south, mode: 'QUOTE', chargePaise: null }, { ...local, mode: 'QUOTE', chargePaise: null }]) {
    assert.deepEqual(deliveryQuote(zone, '2026-12-11', 'quote', instant),
      { zone: zone.id, chargePaise: 0, minDays: null, maxDays: null, slotId: 'quote', awaitsQuote: true })
    for (const slot of ['morning', 'afternoon', 'dispatch']) {
      assert.deepEqual(deliveryQuote(zone, '2026-12-11', slot, instant), { error: 'SLOT_UNAVAILABLE' }, zone.id + ' ' + slot)
    }
    // Not before the earliest date, never a Sunday (13 December).
    for (const date of ['2026-12-10', '2026-12-13']) {
      assert.deepEqual(deliveryQuote(zone, date, 'quote', instant), { error: 'SLOT_UNAVAILABLE' }, zone.id + ' ' + date)
    }
  }
  assert.deepEqual(quoteSlots('2026-12-11', instant).slots, [{ id: 'quote', date: '2026-12-11' }])
  assert.deepEqual(quoteSlots('2026-12-13', instant).slots, [])
  // "quote" is never a slot of a FIXED zone; a CLOSED zone takes nothing.
  for (const [zone, error] of [[south, 'SLOT_UNAVAILABLE'], [local, 'SLOT_UNAVAILABLE'], [{ ...south, mode: 'CLOSED', chargePaise: null }, 'DELIVERY_UNAVAILABLE']]) {
    assert.deepEqual(deliveryQuote(zone, '2026-12-11', 'quote', instant), { error }, zone.id + ' ' + zone.mode)
  }
})
