import { lookup } from 'node:dns/promises'
import { get } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { normalizeProductImage } from '../catalogDatabase.js'
import { uploadAdminMedia } from '../cloudinary.js'
import manifest from '../../shared/cloudinary-media.json' with { type: 'json' }

const blocked = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(address, bits)

export class AdminMediaError extends Error {
  constructor(readonly kind: 'invalid' | 'unavailable') { super('Administrator media ' + kind) }
}

const limit = 2 * 1024 * 1024
type Media = { mime: string; bytes: Buffer }

export function approvedCloudinaryUrl(value: string, kind: 'image' | 'video', cloud = process.env.CLOUDINARY_CLOUD_NAME) {
  const candidate = (manifest as Record<string, string>)[value] ?? value
  try {
    const url = new URL(candidate)
    if (!cloud || !/^[a-z0-9_-]+$/i.test(cloud) || url.origin !== 'https://res.cloudinary.com' || url.username ||
      url.password || url.search || url.hash || url.href.length > 512) return
    if (!url.pathname.startsWith('/' + cloud + '/' + kind + '/upload/') ||
        !/^\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/.test(url.pathname)) return
    return url.href
  } catch { return }
}

export function publicImageDestination(address: string) {
  return isIP(address) === 4 && !blocked.check(address)
}

async function downloadExternalImage(value: string) {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      isIP(url.hostname) || !/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(url.hostname)) throw new AdminMediaError('invalid')
  const signal = AbortSignal.timeout(6000)
  let addresses
  try {
    addresses = await Promise.race([lookup(url.hostname, { all: true, family: 4 }),
      new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new AdminMediaError('invalid')), { once: true }))])
  } catch { throw new AdminMediaError('invalid') }
  if (!addresses.length || addresses.some(record => !publicImageDestination(record.address))) throw new AdminMediaError('invalid')
  const pinned = addresses[0].address
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const request = get(url, {
      signal, family: 4, agent: false,
      headers: { Accept: 'image/jpeg,image/png,image/webp', 'Accept-Encoding': 'identity' },
      lookup: (_host, _options, done) => done(null, pinned, 4),
    }, resolve)
    request.once('error', reject)
  }).catch(() => { throw new AdminMediaError('invalid') })
  if (response.statusCode !== 200 || Number(response.headers['content-length']) > limit ||
      (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
    response.destroy()
    throw new AdminMediaError('invalid')
  }
  const buffers: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of response) {
      size += chunk.length
      if (size > limit) throw new AdminMediaError('invalid')
      buffers.push(chunk)
    }
  } catch { throw new AdminMediaError('invalid') }
  const image = await normalizeProductImage(Buffer.concat(buffers, size))
  if (!image) throw new AdminMediaError('invalid')
  return image
}

const knownAssets = new Set(Object.values(manifest))

async function verifyCloudImage(url: string) {
  try {
    const response = await fetch(url, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(5000) })
    return response.ok && /^image\/(?:jpeg|png|webp|avif)(?:;|$)/i.test(response.headers.get('content-type') ?? '')
  } catch { return false }
}

export function adminMedia(upload = uploadAdminMedia, download = downloadExternalImage, verifyImage = verifyCloudImage) {
  async function save(file: Media) {
    try {
      const result = await upload(file)
      const kind = file.mime.startsWith('image/') ? 'image' : 'video'
      const url = result && approvedCloudinaryUrl(result.url, kind)
      if (url) return url
    } catch { /* The client receives a fixed message without provider credentials or URLs. */ }
    throw new AdminMediaError('unavailable')
  }
  return {
    save,
    async image(file?: Media, value?: string) {
      if (file) return save(file)
      if (!value) throw new AdminMediaError('invalid')
      const existing = approvedCloudinaryUrl(value, 'image')
      if (existing) {
        if (knownAssets.has(existing) || await verifyImage(existing)) return existing
        throw new AdminMediaError('invalid')
      }
      return save(await download(value))
    },
  }
}
