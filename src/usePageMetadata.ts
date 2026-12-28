import { useEffect } from 'react'
import { catalogTitle, categoryDescription, getSeoPage, productDescription, type SeoPage } from '../shared/seo'
import { categoryShopPath, isSoldOut, productSlug, type CatalogCategory } from './data/catalogClient'
import { checkoutIsOpen } from './data/orderStage'
import type { Product, Weight } from './pages/ModulePages'
import { defaultSiteOrigin, getHeadFields, type LiveOffer } from '../shared/seoHead'

// The page's name, description and picture, from the live product or category when the shop has one.
export function livePage(pathname: string, search: string, product?: Product, category?: CatalogCategory): SeoPage {
  const page = { ...getSeoPage(pathname, search) }
  const filtered = ['q', 'sort', 'wishlist'].some(key => new URLSearchParams(search).has(key))
  if (product) {
    Object.assign(page, { path: '/products/' + productSlug(product), title: catalogTitle(product.name),
      heading: product.name, description: productDescription(product.name, product.description), image: product.image, indexable: !filtered })
  } else if (category && category.route !== 'gift-boxes') {
    Object.assign(page, { path: '/' + categoryShopPath(category), title: catalogTitle(category.name),
      heading: category.name, description: categoryDescription(category.name), image: category.image, indexable: !filtered })
  }
  return page
}

// A live product's packs. While online payment is closed, a pack in stock can be bought only from the shop.
export const liveOffers = (product: Product, open: boolean): LiveOffer[] => (Object.entries(product.prices) as [Weight, number][])
  .filter(([, price]) => price > 0)
  .map(([weight, price]) => ({ weight, price, availability: isSoldOut(product, weight) ? 'OutOfStock' : open ? 'InStock' : 'InStoreOnly' }))

function applyHead(page: SeoPage, liveCatalogPage: boolean, offers?: LiveOffer[]) {
  const { canonical, meta, schema } = getHeadFields(page, import.meta.env.VITE_SITE_URL || defaultSiteOrigin, liveCatalogPage, offers)
  document.title = page.title

  let link = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]')
  if (canonical) {
    if (!link) {
      link = document.createElement('link')
      link.rel = 'canonical'
      document.head.append(link)
    }
    link.href = canonical
  } else {
    link?.remove()
  }

  for (const tag of document.head.querySelectorAll<HTMLMetaElement>('meta[property^="og:"], meta[name^="twitter:"]')) {
    const key = tag.getAttribute('property') || tag.name
    if (!(key in meta)) tag.remove()
  }
  for (const [key, content] of Object.entries(meta)) {
    const attribute = key.startsWith('og:') ? 'property' : 'name'
    let tag = document.head.querySelector<HTMLMetaElement>(`meta[${attribute}="${key}"]`)
    if (!tag) {
      tag = document.createElement('meta')
      tag.setAttribute(attribute, key)
      document.head.append(tag)
    }
    tag.content = content
  }

  let script = document.head.querySelector<HTMLScriptElement>('#store-seo-schema')
  if (schema) {
    if (!script) {
      script = document.createElement('script')
      script.type = 'application/ld+json'
      script.id = 'store-seo-schema'
      document.head.append(script)
    }
    script.textContent = JSON.stringify(schema)
  } else {
    script?.remove()
  }
}

export function usePageMetadata(pathname: string, search: string, product?: Product, category?: CatalogCategory) {
  useEffect(() => {
    const page = livePage(pathname, search, product, category)
    const liveCatalogPage = Boolean(product || (category && category.route !== 'gift-boxes'))
    applyHead(page, liveCatalogPage)
    // Offers only from the live catalog, once the server has said whether it takes orders (the checkout page's own rule).
    if (!product || import.meta.env.VITE_CATALOG_API_ENABLED === '0') return
    const controller = new AbortController()
    const open = import.meta.env.VITE_POSTGRES_CHECKOUT === '1'
      ? fetch('/api/v1/checkout/status', { signal: controller.signal }).then(response => response.ok ? response.json() : null).then(checkoutIsOpen).catch(() => false)
      : Promise.resolve(false)
    void open.then(isOpen => { if (!controller.signal.aborted) applyHead(page, liveCatalogPage, liveOffers(product, isOpen)) })
    return () => controller.abort()
  }, [pathname, search, product, category])
}
