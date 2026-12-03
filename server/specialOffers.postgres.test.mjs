import assert from 'node:assert/strict'
import { test } from 'node:test'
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
  assert.equal(await db.specialOffer.count(), 0, 'Provide a fresh disposable database.')
  const store = foundationSpecialOfferStore(db)
  const seeded = await store.list()
  assert.deepEqual(seeded.map(offer => offer.kind), ['combo', 'combo', 'combo', 'combo', 'combo', 'special'])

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
