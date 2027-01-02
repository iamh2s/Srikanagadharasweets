import { adminPath, isAdminPath } from './adminRoute.js'
import { CANCEL_FEE_PERCENT } from './cancelRule.js'
import { catalogProducts, categories } from './catalog.js'
import { catalogSlug } from './catalogSlug.js'
import { deliveryPage } from './deliveryPage.js'

export type SeoPage = {
  path: string
  title: string
  description: string
  image: string
  heading: string
  indexable: boolean
}

const brand = 'Sri Kanagadhara Sweets'
const defaultImage = '/brand/indian-sweets-hero.webp'

// Category and product titles and descriptions; the static page and the live page share them.
// The place is the state the shop sends to. A long name drops "Online" so the title is not cut off.
export function catalogTitle(name: string) {
  const title = `${name} Online in Tamil Nadu | ${brand}`
  return title.length <= 65 ? title : `${name} in Tamil Nadu | ${brand}`
}
// The sweets are made in Ambur (owner, 31 Dec 2026); the kitchen's address is never published. These say where they are sent from.
const sentence = 'from Ambur by courier all over Tamil Nadu and India.'
export const productDescription = (name: string, description: string) =>
  `${description.trim().replace(/([^.!?])$/, '$1.')} ${name} is sent ${sentence}`
// Words of its own for a category, by its slug (2 Jan 2027).
const categoryWords: Partial<Record<string, string>> = {
  'ghee-sweets': `Ghee Mysore Pak and Special Laddoo in 250 g, 500 g and 1 kg packs. Sent ${sentence}`,
}
export const categoryDescription = (name: string, examples = '') => categoryWords[catalogSlug(name)] ??
  `Explore our ${name.toLowerCase()}${examples && ', including ' + examples}. Sent ${sentence}`

// One more line about a sweet or a category, by its slug, on the page and in the built HTML: other spellings people search for,
// and what the owner says is in it (30 and 31 Dec 2026). The meta description stays without it, so it stays short.
export const sweetLines: Partial<Record<string, { text: string, link?: string, after?: string, question?: [string, string] }>> = {
  baatusha: { text: 'Also called Badusha.' },
  'dry-fruit-sweets': { text: 'Kaju Katli and Kaju Roll are made with cashew. Dry Fruit Halwa has cashew, almond and pista.' },
  'ghee-mysore-pak': { text: 'Made only with ghee. We do not add oil or vanaspati.', question: ['How many pieces are in 1 kg of Ghee Mysore Pak?', '18 to 20 pieces.'] },
  'ghee-sweets': { text: 'Two of our sweets are made only with ghee, with no oil: Ghee Mysore Pak and', link: 'Special Laddoo' },
  laddu: { text: 'Also spelled Laddoo or Ladoo. Made with oil and a little ghee. Want it made only with ghee? See our', link: 'Special Laddoo', after: ', which also has a little cashew.' },
  'milk-sweets': { text: 'Milk Cake and Kalakand are made with milk. Khoya Samosa has a khoya and cashew filling.' },
  // A link follows its text and ends the sentence, unless words come after it.
  'mysore-pak': { text: 'Made with oil and a little ghee. Want it made only with ghee? See our', link: 'Ghee Mysore Pak' },
  sonpapdi: { text: 'Also called Soan Papdi.' },
  'special-laddoo': { text: 'Made only with ghee. We do not add oil or vanaspati.' },
}

function page(path: string, heading: string, description: string, image = defaultImage): SeoPage {
  // The catalog reserves this path, but the Milk Cake photograph has not been supplied.
  const previewImage = image === '/products/milk-cake.webp' ? defaultImage : image
  return { path, heading, title: `${heading} | ${brand}`, description, image: previewImage, indexable: true }
}

const informationPages = [
  page('/', 'Traditional Tamil Nadu Sweets Online', `Sri Kanagadhara Sweets: traditional sweets, sent ${sentence} Compare pack sizes and find festive gifts.`),
  page('/shop-all', 'Shop the Sweets Collection', 'Browse the full Sri Kanagadhara collection by category. Compare Mysore Pak, Kaju Katli, laddus and other favourites, with weights and prices for each pack.'),
  { ...page('/sweets', 'Indian Sweets', `Choose traditional, milk, cashew and ghee sweets, sent ${sentence}`), title: catalogTitle('Indian Sweets') },
  { ...page('/gift-boxes', 'Sweet Gift Boxes', `Gifts for festivals, weddings and offices, with a 1 kg assorted sweets box for ₹750. Sent ${sentence}`), title: catalogTitle('Sweet Gift Boxes') },
  page('/special-offers', 'Special Offers', 'ASSORTED SWEETS: a 1 kg box of sweets of your choice for ₹750 at Sri Kanagadhara Sweets. Kaju Katli and Kaju Roll are not included.'),
  page('/our-story', 'Our Story', 'Meet Sri Kanagadhara Sweets and discover the textures, flavours and gifting traditions behind a shared box of Indian sweets.', '/brand/laddu-maker.webp'),
  { ...page(deliveryPage.path, deliveryPage.heading, deliveryPage.description), title: `Sweets Delivery in Tamil Nadu and India | ${brand}` },
  page('/contact', 'Contact Us', 'Contact Sri Kanagadhara Sweets in Ambur for questions about products, gift boxes, bulk quantities, pre-booking and orders.'),
  page('/faq', 'Frequently Asked Questions', 'Answers about courier delivery, payment, cancelling an order, ingredients and pack sizes at Sri Kanagadhara Sweets.'),
  page('/shipping', 'Shipping and Delivery', 'Sri Kanagadhara Sweets delivers all over India. Delivery is by courier only. After you order, we email you the courier charge and a payment link.'),
  page('/returns', 'Cancellation and Refunds', `How to cancel an order, the ${CANCEL_FEE_PERCENT}% cancellation fee, how to report damaged or wrong items, and when your money comes back.`),
  page('/privacy', 'Privacy Information', 'Learn how the storefront handles your saved shopping selections and how to contact the shop with a privacy question.'),
  page('/cookies', 'Cookie Policy', 'See each cookie and browser storage item this storefront uses, what it is for and how long it lasts, and change your cookie settings.'),
  page('/terms', 'Terms of Purchase', 'Prices with GST, online payment through Razorpay, order confirmation and the other terms for buying from Sri Kanagadhara Sweets.'),
  page('/grievance', 'Raise a Concern', 'Tell Sri Kanagadhara Sweets about a product, delivery or shopping concern. We acknowledge every concern within 48 hours.'),
  page('/bulk-enquiry', 'Wedding and Bulk Sweets in Tamil Nadu', 'Planning wedding gifts or sweets for the office? Enquire about quantities, preferred sweets and a quote from Sri Kanagadhara Sweets in Ambur.'),
  page('/festival-preorders', 'Festival Sweets for Pongal and Diwali', 'Traditional sweets for your festival, made in Ambur and sent by courier all over Tamil Nadu and India.'),
]

const collectionPages = categories.filter(category => category.route !== 'gift-boxes').map(category => {
  const items = catalogProducts.filter(product => product.category === category.name)
  const examples = items.slice(0, 3).map(product => product.name).join(', ')
  const description = categoryDescription(category.name, examples)
  return { ...page(`/sweets/${catalogSlug(category.name)}`, category.name, description, items[0]?.image), title: catalogTitle(category.name) }
})

const productPages = catalogProducts.map(product => ({
  ...page(
    `/products/${catalogSlug(product.name)}`, product.name,
    productDescription(product.name, product.description),
    product.image,
  ),
  title: catalogTitle(product.name),
}))

export const publicPages = [...informationPages, ...collectionPages, ...productPages]
const byPath = new Map(publicPages.map(item => [item.path, item]))

export const seoAliases: Record<string, string> = {
  '/about': '/our-story',
  '/bulk-orders': '/bulk-enquiry',
  '/savouries': '/sweets', // the shop sells only sweets (owner, 11 Dec 2026)
  '/stores': '/contact', // nobody can visit the shop (owner, 30 Dec 2026)
  '/policies/shipping': '/shipping',
  '/policies/returns': '/returns',
  '/policies/privacy': '/privacy',
  '/policies/cookies': '/cookies',
  '/policies/terms': '/terms',
  '/policies/grievance': '/grievance',
  ...Object.fromEntries(categories.filter(item => item.route === 'gift-boxes')
    .map(item => [`/sweets/${catalogSlug(item.name)}`, '/gift-boxes'])),
  ...Object.fromEntries(catalogProducts.map(item => [
    `/sweets/${catalogSlug(item.category)}/${catalogSlug(item.name)}`,
    `/products/${catalogSlug(item.name)}`,
  ])),
}

const privateTitles = new Map([
  [adminPath, 'Store Administration'], ['/account', 'Your Account'], ['/account/orders', 'Order History'],
  ['/account/addresses', 'Saved Addresses'], ['/account/wishlist', 'Your Wishlist'], ['/cart', 'Your Shopping Bag'],
  ['/checkout', 'Checkout'], ['/payment/status', 'Payment Status'], ['/order-status', 'Order Status'],
  ['/track-order', 'Track an Order'], ['/my-code', 'My Code'], ['/search', 'Search the Catalog'], ['/maintenance', 'Store Maintenance'],
  ['/500', 'Store Unavailable'], ['/404', 'Page Not Found'],
])

export function getSeoPage(pathname: string, search = ''): SeoPage {
  const route = '/' + pathname.replace(/^\/+|\/+$/g, '')
  const canonical = /^\/festival\/[^/]+$/.test(route) ? '/festival-preorders' : seoAliases[route] ?? route
  const publicPage = byPath.get(canonical)
  if (publicPage) {
    const params = new URLSearchParams(search)
    return ['q', 'sort', 'wishlist'].some(key => params.has(key))
      ? { ...publicPage, indexable: false }
      : publicPage
  }
  let path = route
  if (isAdminPath(route)) path = adminPath
  else if (/^\/(?:orders\/[^/]+\/confirmation|account\/orders\/[^/]+)$/.test(route)) path = '/order-status'
  else if (!privateTitles.has(route)) path = '/404'
  const heading = privateTitles.get(path)!
  return { ...page(path, heading, `${heading} at ${brand}.`), indexable: false }
}
