export function validImageUrl(value: string) {
  if (/^\/products\/[A-Za-z0-9_-]+\.(?:png|jpe?g|webp)$/i.test(value)) return true
  if (/^\/api\/v1\/catalog-images\/[a-f0-9]{64}$/.test(value)) return true
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  } catch { return false }
}
