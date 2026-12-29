import { getSeoPage, publicPages, type SeoPage } from './seo.js'
import { postalAddress, internationalPhone, storeEmail, storeHours, storeMapUrl } from './storeLocation.js'
import { catalogProducts, categories } from './catalog.js'
import { catalogSlug } from './catalogSlug.js'
import { topics } from './supportTopics.js'
import { deliveryPage } from './deliveryPage.js'
import { cloudinaryMedia } from './cloudinaryMedia.js'

export const defaultSiteOrigin = 'https://srikanagadharasweets.shakshagroupllp.in'
const businessName = 'Sri Kanagadhara Sweets'
const shortName = 'Kanagadhara Sweets'
const weekDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const canonicalPaths = new Set(publicPages.map(page => page.path))

// One pack of a live product. The static pages carry none: the admin can change prices and stock.
export type LiveOffer = { weight: string; price: number; availability: 'InStock' | 'InStoreOnly' | 'OutOfStock' }

// The sweets a static list page names: every one on /shop-all, the category's own on a category page.
function listedProducts(path: string) {
  if (path === '/shop-all') return catalogProducts
  const category = categories.find(item => path === '/sweets/' + catalogSlug(item.name))
  return category ? catalogProducts.filter(item => item.category === category.name) : []
}

// Only what we know: no rating, founding date, coordinates or social links.
function graphFor(page: SeoPage, origin: string, canonical: string, image: string, offers?: LiveOffer[]) {
  const url = (path: string) => new URL(path, origin).href
  const storeId = origin + '/#store'
  const logo = url(cloudinaryMedia('/brand/sri-kanagadhara-logo.webp'))
  const graph: Record<string, unknown>[] = []
  if (['/', '/stores', '/contact'].includes(page.path)) {
    graph.push({
      '@type': 'Store', '@id': storeId, name: businessName, alternateName: shortName, url: url('/'), logo, image: logo,
      email: storeEmail, telephone: internationalPhone, address: { '@type': 'PostalAddress', ...postalAddress },
      areaServed: [{ '@type': 'State', name: 'Tamil Nadu' }, { '@type': 'Country', name: 'India' }], currenciesAccepted: 'INR',
      hasMap: storeMapUrl, sameAs: [storeMapUrl],
      openingHoursSpecification: [{ '@type': 'OpeningHoursSpecification', dayOfWeek: weekDays, ...storeHours }],
      parentOrganization: { '@type': 'Organization', name: 'SHAKSHA GROUP LLP' },
    })
  }
  if (page.path === '/') {
    graph.push({ '@type': 'WebSite', '@id': origin + '/#website', url: url('/'), name: businessName, alternateName: shortName, publisher: { '@id': storeId } })
    return graph
  }
  const product = page.path.startsWith('/products/')
  if (product) {
    graph.push({
      '@type': 'Product', name: page.heading, description: page.description, url: canonical, image,
      brand: { '@type': 'Brand', name: businessName },
      ...(offers?.length && { offers: offers.map(offer => ({
        '@type': 'Offer', name: offer.weight, price: offer.price, priceCurrency: 'INR',
        availability: 'https://schema.org/' + offer.availability, url: canonical,
        seller: { '@type': 'Store', '@id': storeId, name: businessName },
      })) }),
    })
  }
  const middle = product || page.path.startsWith('/sweets/') ? [getSeoPage('/shop-all')] : []
  graph.push({
    '@type': 'BreadcrumbList',
    itemListElement: [{ heading: 'Home', path: '/' }, ...middle, page].map((step, index) =>
      ({ '@type': 'ListItem', position: index + 1, name: step.heading, item: url(step.path) })),
  })
  const listed = listedProducts(page.path)
  if (listed.length) {
    graph.push({ '@type': 'ItemList', itemListElement: listed.map((item, index) =>
      ({ '@type': 'ListItem', position: index + 1, name: item.name, url: url('/products/' + catalogSlug(item.name)) })) })
  }
  // The visible questions and answers, word for word.
  const questions: readonly (readonly [string, string, string?])[] = page.path === '/faq' ? topics.faq.entries : page.path === deliveryPage.path ? deliveryPage.questions : []
  if (questions.length) {
    graph.push({ '@type': 'FAQPage', mainEntity: questions.map(([name, text]) =>
      ({ '@type': 'Question', name, acceptedAnswer: { '@type': 'Answer', text } })) })
  }
  return graph
}

export function getHeadFields(page: SeoPage, siteUrl: string, liveCatalogPage = false, offers?: LiveOffer[]) {
  const site = new URL(siteUrl || defaultSiteOrigin)
  if (!['https:', 'http:'].includes(site.protocol)) throw new Error('VITE_SITE_URL must be an HTTP or HTTPS origin')
  const canonical = (canonicalPaths.has(page.path) || liveCatalogPage) ? new URL(page.path, site.origin).href : ''
  const image = new URL(cloudinaryMedia(page.image || '/brand/sri-kanagadhara-logo.webp'), site.origin).href
  const product = page.path.startsWith('/products/')
  const meta = {
    description: page.description,
    robots: page.indexable ? 'index, follow, max-image-preview:large' : 'noindex, follow',
    'og:site_name': businessName,
    'og:locale': 'en_IN',
    'og:type': product && page.indexable ? 'product' : 'website',
    ...(canonical ? { 'og:url': canonical } : {}),
    'og:title': page.title,
    'og:description': page.description,
    'og:image': image,
    'twitter:card': 'summary_large_image',
    'twitter:title': page.title,
    'twitter:description': page.description,
    'twitter:image': image,
  }
  const schema = page.indexable && canonical
    ? { '@context': 'https://schema.org', '@graph': graphFor(page, site.origin, canonical, image, offers) }
    : null
  return { canonical, meta, schema }
}
