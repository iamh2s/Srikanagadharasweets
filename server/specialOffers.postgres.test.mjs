import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { foundationSpecialOfferStore } from './dist/server/infrastructure/foundationSpecialOffers.js'

test('foundation offers persist edits and media in PostgreSQL', async t => {
  const connectionString = process.env.SKS_OFFER_TEST_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_offer_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  t.after(() => db.$disconnect())
  // A fresh database holds only the offer the migrations add; the store seeds nothing at runtime (owner, 14 Dec).
  assert.equal(await db.specialOffer.count(), 1, 'Provide a fresh disposable database.')
  const store = foundationSpecialOfferStore(db)
  assert.deepEqual((await store.list()).map(offer => [offer.kind, offer.title, offer.basePricePaise, offer.discountPercent,
    offer.offerPricePaise, offer.imageUrl, offer.videoUrl, offer.published]), [['special', 'ASSORTED SWEETS', 75000, 0, 75000, null, null, true]])
  assert.equal(await db.specialOffer.count(), 1)

  const draftFields = {
    kind: 'combo',
    title: 'Postgres persistence fixture',
    description: 'A short test offer.',
    details: 'Test details',
    basePricePaise: 100000,
    discountPercent: 25,
    published: false,
  }
  const draft = await store.create(draftFields, 'integration-test')
  assert.ok(draft)
  assert.equal(draft.offerPricePaise, 75000)
  assert.ok((await foundationSpecialOfferStore(db).list(true)).some(offer => offer.id === draft.id))

  const published = await store.update(draft.id, {
    ...draftFields,
    published: true,
    imageData: { mime: 'image/webp', bytes: Buffer.from('cover image fixture') },
    videoData: { mime: 'video/mp4', bytes: Buffer.from('video fixture') },
  }, 'integration-test')
  assert.ok(published)
  assert.equal(published.published, true)
  assert.ok(published.imageUrl)
  assert.ok(published.videoUrl)
  const imageId = published.imageUrl.split('/').at(-1)
  const videoId = published.videoUrl.split('/').at(-1)
  assert.ok(imageId)
  assert.ok(videoId)
  assert.equal((await store.media(imageId))?.mime, 'image/webp')
  assert.equal((await store.media(videoId))?.mime, 'video/mp4')

  const withoutVideo = await store.update(draft.id, {
    ...draftFields,
    published: true,
    videoData: null,
  }, 'integration-test')
  assert.equal(withoutVideo?.videoUrl, null)
  const hidden = await store.update(draft.id, draftFields, 'integration-test')
  assert.match(hidden.imageUrl, /\/admin\/offer-media\//)
  assert.equal(await store.media(imageId), undefined)
  assert.equal((await store.media(imageId, true))?.mime, 'image/webp')
  assert.equal(await store.archive(draft.id, 'integration-test'), true)
  assert.equal(await store.media(imageId, true), undefined)
  assert.equal((await store.get(draft.id)), undefined)
})

// Owner, 14 Dec: the live offers become one published 1 kg ASSORTED SWEETS box at ₹750; the earlier offers are archived, not deleted.
test('the assorted sweets migration archives the earlier offers, adds the one offer, and a rerun changes nothing', async t => {
  const url = new URL(process.env.SKS_OFFER_TEST_DATABASE_URL ?? '')
  assert.equal(url.hostname, '127.0.0.1')
  const folder = new URL('./prisma/migrations/', import.meta.url)
  const change = '20261214000200_assorted_sweets_offer'
  const revisions = (await readdir(folder, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name <= change).map(entry => entry.name).sort()
  assert.equal(revisions.at(-1), change)
  const sql = revision => readFile(new URL(revision + '/migration.sql', folder), 'utf8')
  const offers = async client => (await client.query(`SELECT "seedKey", "kind", "title", "description", "details", "basePricePaise",
    "discountPercent", "imageId", "imagePath", "videoId", "published", "archived" FROM "SpecialOffer" ORDER BY "id"`)).rows
  const assorted = { seedKey: 'assorted-sweets', kind: 'special', title: 'ASSORTED SWEETS',
    description: '1 kg box of sweets of your choice for ₹750. Kaju Katli and Kaju Roll are not included.',
    details: 'Make your own 1 kg box with any of our sweets, mixed as you like. Kaju Katli and Kaju Roll are not included. '
      + 'After you order, call or WhatsApp us with your choice of sweets.',
    basePricePaise: 75000, discountPercent: 0, imageId: null, imagePath: null, videoId: null, published: true, archived: false }
  for (const live of [false, true]) {
    const schema = 'assorted_' + randomUUID().replaceAll('-', '')
    const client = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
    await client.connect()
    t.after(async () => { try { await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE') } finally { await client.end() } })
    await client.query('CREATE SCHEMA "' + schema + '"')
    for (const revision of revisions.slice(0, -1)) await client.query(await sql(revision))
    if (live) {
      // Live-like rows, as the old runtime seed made them: the owner renamed the signature offer, archived the custom combo
      // earlier and keeps an unpublished draft of their own.
      await client.query(`INSERT INTO "SpecialOffer" ("seedKey", "kind", "title", "description", "details", "basePricePaise", "imagePath",
        "published", "archived", "updatedAt") VALUES
        ('signature-sweets', 'special', 'Our Signature Sweets (edited)', 'd', 'x', 120000, '/brand/a.webp', true, false, now()),
        ('custom-combo', 'combo', 'Plan a custom combo', 'd', 'x', NULL, '/brand/b.webp', false, true, now()),
        ('combo-daily-sharing', 'combo', 'Daily Sharing Combo', 'd', 'x', 50000, NULL, true, false, now()),
        ('combo-cashew-classic', 'combo', 'Cashew Classic Combo', 'd', 'x', 90000, NULL, true, false, now()),
        ('combo-festival-family', 'combo', 'Festival Family Combo', 'd', 'x', 110000, NULL, true, false, now()),
        ('combo-premium-celebration', 'combo', 'Premium Celebration Combo', 'd', 'x', 150000, NULL, true, false, now()),
        (NULL, 'combo', 'Owner draft', 'd', 'x', 40000, NULL, false, false, now())`)
    }
    const before = live ? await offers(client) : []
    await client.query(await sql(change))
    const after = await offers(client)
    // Exactly one offer is live; every earlier seeded or published offer is archived and unpublished, its content kept.
    assert.deepEqual(after.filter(row => row.published && !row.archived), [assorted])
    assert.deepEqual(after.filter(row => row.seedKey !== 'assorted-sweets'), before.map(row => row.title === 'Owner draft' ? row
      : { ...row, published: false, archived: true }))
    // A rerun, as after a repair, changes nothing.
    await client.query(await sql(change))
    assert.deepEqual(await offers(client), after)
  }
})
