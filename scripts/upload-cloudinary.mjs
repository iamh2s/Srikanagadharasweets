import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile, rename } from 'node:fs/promises'
import { extname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../public/', import.meta.url))
const manifestFile = fileURLToPath(new URL('../shared/cloudinary-media.json', import.meta.url))
const credentials = process.env.CLOUDINARY_URL && new URL(process.env.CLOUDINARY_URL)
const cloud = credentials?.hostname ?? process.env.CLOUDINARY_CLOUD_NAME
const key = credentials ? decodeURIComponent(credentials.username) : process.env.CLOUDINARY_API_KEY
const secret = credentials ? decodeURIComponent(credentials.password) : process.env.CLOUDINARY_API_SECRET
const preset = process.env.CLOUDINARY_UPLOAD_PRESET
if (!cloud || !/^[a-z0-9_-]+$/i.test(cloud) || (!(key && secret) && !preset)) {
  throw new Error('Configure CLOUDINARY_URL or CLOUDINARY_CLOUD_NAME and CLOUDINARY_UPLOAD_PRESET.')
}
// Keep verified links for assets whose local originals have been removed.
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !/\.(webp|png|jpg|jpeg|gif|avif|svg|mp4|webm|mov)$/i.test(entry.name)) continue
  const path = join(entry.parentPath, entry.name)
  const asset = relative(root, path).split(sep).join('/')
  const resource = /\.(mp4|webm|mov)$/i.test(asset) ? 'video' : 'image'
  const bytes = await readFile(path)
  const fingerprint = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  const publicId = 'sri-kanagadhara/' + asset.slice(0, -extname(asset).length) + '-' + fingerprint
  const form = new FormData()
  form.set('file', new Blob([bytes]), entry.name)
  form.set('public_id', publicId)
  if (key && secret) {
    const timestamp = String(Math.floor(Date.now() / 1000))
    form.set('timestamp', timestamp)
    form.set('api_key', key)
    form.set('overwrite', 'false')
    form.set('signature', createHash('sha256').update('overwrite=false&public_id=' + publicId + '&timestamp=' + timestamp + secret).digest('hex'))
  } else {
    form.set('upload_preset', preset)
  }
  const response = await fetch('https://api.cloudinary.com/v1_1/' + cloud + '/' + resource + '/upload', { method: 'POST', body: form })
  if (!response.ok) throw new Error('Cloudinary upload failed for ' + asset + ' (HTTP ' + response.status + ').')
  const uploaded = await response.json()
  const url = new URL(uploaded.secure_url)
  if (url.protocol !== 'https:' || url.hostname !== 'res.cloudinary.com' || uploaded.resource_type !== resource) throw new Error('Unexpected delivery URL for ' + asset)
  const check = await fetch(url, { method: 'HEAD' })
  if (!check.ok) throw new Error('Delivery check failed for ' + asset)
  manifest['/' + asset] = url.href
  console.log('Verified ' + asset)
}
if (!Object.keys(manifest).length) throw new Error('No storefront media found.')
await writeFile(manifestFile + '.tmp', JSON.stringify(manifest, null, 2) + '\n')
await rename(manifestFile + '.tmp', manifestFile)
