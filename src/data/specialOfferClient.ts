import type { Product } from '../pages/ModulePages'
import { cloudinaryMedia } from '../../shared/cloudinaryMedia'

export type SpecialOffer = {
  id: number
  signature?: boolean
  kind: 'special' | 'combo'
  title: string
  description: string
  details: string
  basePricePaise: number | null
  discountPercent: number
  offerPricePaise: number | null
  discountPaise: number
  imageUrl: string | null
  videoUrl: string | null
  published: boolean
}

export type StorefrontOffers = {
  items: SpecialOffer[]
  status: 'loading' | 'ready' | 'failed'
  error?: string
}

async function loadOffers(path: string, signal?: AbortSignal, cache?: RequestCache): Promise<SpecialOffer[]> {
  const response = await fetch(path, { signal, ...(cache && { cache }) })
  const body: { data?: unknown; error?: { message?: string } } = await response.json()
  if (!response.ok || !Array.isArray(body.data)) {
    throw new Error(body.error?.message ?? 'Offers could not be loaded.')
  }
  return (body.data as SpecialOffer[]).map(offer => ({ ...offer,
    imageUrl: offer.imageUrl && cloudinaryMedia(offer.imageUrl),
    videoUrl: offer.videoUrl && cloudinaryMedia(offer.videoUrl),
  }))
}

export function fetchSpecialOffers(signal?: AbortSignal, cache?: RequestCache) {
  return loadOffers('/api/v1/special-offers', signal, cache)
}

export function fetchAdminSpecialOffers(signal?: AbortSignal) {
  return loadOffers('/api/v1/admin/offers', signal, 'no-store')
}

const wholeOfferPrice = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 })
const fractionalOfferPrice = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })

export function formatOfferPrice(paise: number) {
  return (paise % 100 === 0 ? wholeOfferPrice : fractionalOfferPrice).format(paise / 100)
}

export function offerCartProduct(offer: SpecialOffer): Product | undefined {
  if (!offer.published || !offer.offerPricePaise) return
  const price = offer.offerPricePaise / 100
  return {
    id: -offer.id,
    name: offer.title,
    description: offer.description,
    category: 'Offers',
    image: offer.imageUrl ?? '/brand/homegift.webp',
    prices: { '250g': price, '500g': price, '1kg': price },
  }
}
