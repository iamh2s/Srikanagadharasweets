import media from './cloudinary-media.json' with { type: 'json' }

export const firstHomeSlide = '/brand/hero-slide-1.webp'
const originalImage = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(v\d+\/)/

// A Map, so manifest lookups never reach Object.prototype (a key such as "constructor").
const manifest = new Map(Object.entries(media as Record<string, string>))

export function cloudinaryMedia(path: string) {
  return manifest.get(path) ?? path
}

export function optimizedCloudinaryImage(path: string, width: number) {
  return cloudinaryMedia(path).replace(originalImage, `$1c_limit,w_${width}/q_auto/f_auto/$2`)
}

export function heroImageSources(path: string) {
  const src = cloudinaryMedia(path)
  if (!originalImage.test(src)) return { src }
  return {
    src: optimizedCloudinaryImage(src, 1440),
    srcSet: [640, 960, 1440, 1920].map(width =>
      `${optimizedCloudinaryImage(src, width)} ${width}w`).join(', '),
    sizes: '100vw',
  }
}
