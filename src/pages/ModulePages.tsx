import { CinematicHero } from '../components/CinematicHero'
import { ContactPage } from './ContactPage'
import { GiftBoxesPage } from './GiftBoxesPage'
import { ProductPage } from './ProductPage'
import { StoryPage } from './StoryPage'
import { SpecialOffersPage } from './SpecialOffersPage'
import type { CatalogCategory } from '../data/catalogClient'
import type { StorefrontOffers } from '../data/specialOfferClient'

export type Weight = '250g' | '500g' | '1kg'

export type Product = {
  id: number
  slug?: string
  categorySlug?: string
  bestSeller?: boolean
  inStock?: boolean
  name: string
  description: string
  category: string
  image: string
  videoUrl?: string | null
  prices: Record<Weight, number>
  badge?: string
}

export type Collection = {
  title: string
  subtitle: string
  image: string
  className: string
  link: string
}

export type ModulePagesProps = {
  page: string
  categories: CatalogCategory[]
  offerFeed: StorefrontOffers
  products: Product[]
  collections: Collection[]
  catalogSearch: string
  wishlistOnly: boolean
  weights: Record<number, Weight>
  onWeightChange: (
    productId: number,
    weight: Weight
  ) => void
  onAddToCart: (
    product: Product,
    weight: Weight
  ) => void
  onViewProduct: (product: Product) => void
  wishlist: number[]
  onToggleWishlist: (productId: number) => void
  onNavigate: (path: string) => void
}

export function ModulePages(props: ModulePagesProps) {
  const { page, collections, onNavigate } = props

  return (
    <div
      className={`module-page module-page--${page}`}
      data-page={page}
    >
      {/* 01 — Cinematic hero for every module */}
      {page !== 'contact' && <CinematicHero page={page} />}

      {/* 02 — Shop All, Sweets and Savouries */}
      {['shop-all', 'sweets', 'savouries'].includes(page) && (
        <ProductPage {...props} />
      )}

      {/* 03 — Gift Boxes */}
      {page === 'gift-boxes' && (
        <GiftBoxesPage
          offerFeed={props.offerFeed}
          collections={collections}
          onNavigate={onNavigate}
        />
      )}

      {page === 'special-offers' && (
        <SpecialOffersPage offerFeed={props.offerFeed} addToCart={props.onAddToCart} />
      )}

      {/* 04 — Our Story */}
      {page === 'our-story' && (
        <StoryPage onNavigate={onNavigate} />
      )}

      {/* 05 — Contact */}
      {page === 'contact' && <ContactPage />}

    </div>
  )
}
