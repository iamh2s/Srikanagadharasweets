import { createHash } from 'node:crypto'

type Media = { mime: string; bytes: Buffer }

export async function uploadAdminMedia(media: Media, request = fetch) {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME
  const key = process.env.CLOUDINARY_API_KEY
  const secret = process.env.CLOUDINARY_API_SECRET
  if (!cloud && !key && !secret) return
  if (!cloud || !/^[a-z0-9_-]+$/i.test(cloud) || !key || !secret) throw new Error('Incomplete Cloudinary settings')
  const id = createHash('sha256').update(media.bytes).digest('hex')
  const publicId = 'sri-kanagadhara/admin/' + id
  const timestamp = String(Math.floor(Date.now() / 1000))
  const form = new FormData()
  form.set('file', new Blob([new Uint8Array(media.bytes)], { type: media.mime }), id)
  form.set('public_id', publicId)
  form.set('overwrite', 'false')
  form.set('timestamp', timestamp)
  form.set('api_key', key)
  form.set('signature', createHash('sha256').update('overwrite=false&public_id=' + publicId + '&timestamp=' + timestamp + secret).digest('hex'))
  const type = media.mime.startsWith('video/') ? 'video' : 'image'
  const response = await request('https://api.cloudinary.com/v1_1/' + cloud + '/' + type + '/upload', {
    method: 'POST', body: form, signal: AbortSignal.timeout(90000), redirect: 'error',
  })
  if (!response.ok) throw new Error('Cloudinary upload failed')
  const result = await response.json()
  const url = new URL(result.secure_url)
  if (result.public_id !== publicId || result.resource_type !== type || url.origin !== 'https://res.cloudinary.com' ||
      !url.pathname.startsWith('/' + cloud + '/' + type + '/upload/')) throw new Error('Unexpected Cloudinary asset')
  return { id, url: url.href }
}
