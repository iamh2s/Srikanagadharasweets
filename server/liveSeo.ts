import { setTimeout as wait } from 'node:timers/promises'
import { cloudinaryMedia } from '../shared/cloudinaryMedia.js'
import { loaderLine } from '../shared/loaderLine.js'
import { catalogTitle, categoryDescription, getSeoPage, productDescription, type SeoPage } from '../shared/seo.js'
import { getHeadFields } from '../shared/seoHead.js'
import type { postgresCatalog } from './infrastructure/postgresCatalog.js'

export type LiveCatalog = Pick<ReturnType<typeof postgresCatalog>, 'categories' | 'page'>
type Product = Awaited<ReturnType<LiveCatalog['page']>>['data'][number]
type Category = Awaited<ReturnType<LiveCatalog['categories']>>[number]
type Listing = { products: Map<string, Product>; categories: Map<string, Category>; old?: true }

const catalogPath = /^\/(?:products\/([a-z0-9-]+)|sweets\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?)(?:\/(?:index\.html)?)?$/
// The picture a product or category without its own gets; the built sitemap claims none either.
const placeholder = '/brand/indian-sweets-hero.webp'
const minute = 60_000
// shortcut: a shop with more products or categories than this keeps its built pages only; raise it before the shop gets there.
const maxRows = 2000

// Admins type names and descriptions, so everything that goes into the page passes through here.
const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const links = (pages: { path: string; heading: string }[]) =>
  `<ul>${pages.map(page => `<li><a href="${escape(page.path)}">${escape(page.heading)}</a></li>`).join('')}</ul>`

async function readListing(catalog: LiveCatalog): Promise<Listing> {
  const products = new Map<string, Product>()
  for (let cursor = 0; ;) {
    const { data, nextCursor } = await catalog.page('', undefined, cursor, 200)
    for (const product of data) products.set(product.slug, product)
    if (products.size > maxRows) throw new Error('The live catalogue is too large.')
    if (!nextCursor) break
    cursor = Number(nextCursor)
  }
  // An empty shop is a database that is not filled yet, not a reason to take every sweet out of Google.
  if (!products.size) throw new Error('The live catalogue is empty.')
  const categories = await catalog.categories()
  if (categories.length > maxRows) throw new Error('The live catalogue is too large.')
  return { products, categories: new Map(categories.map(category => [category.slug, category])) }
}

// One list for all requests, read by one of them at a time. When the database does not answer, the last good list stays for
// up to an hour, marked old (then null), and is asked for again in 30 seconds.
function sharedListing(catalog: LiveCatalog) {
  let listing: Listing | null = null
  let readAt = -Infinity
  let goodAt = -Infinity
  let reading: Promise<Listing | null> | undefined
  return async (maxAge = 5 * minute) => {
    if (!reading && Date.now() - readAt >= (listing && !listing.old ? maxAge : minute / 2)) {
      reading = Promise.race([readListing(catalog), wait(2000, null, { ref: false })]).catch(() => null).then(result => {
        if (!result) console.warn(JSON.stringify({ event: 'live_seo_catalog_unavailable' }))
        readAt = Date.now()
        if (result) goodAt = readAt
        listing = result ?? (listing && readAt - goodAt < 60 * minute ? { ...listing, old: true } : null)
        reading = undefined
        return listing
      })
    }
    return reading ?? listing
  }
}

// The same page the browser makes of a live product or category (livePage in src/usePageMetadata.ts).
const productPage = (product: Product): SeoPage => ({ path: '/products/' + product.slug, title: catalogTitle(product.name),
  heading: product.name, description: productDescription(product.name, product.description), image: product.image, indexable: true })
const categoryPage = (category: Category): SeoPage => ({ path: '/sweets/' + category.slug, title: catalogTitle(category.name),
  heading: category.name, description: categoryDescription(category.name), image: category.image, indexable: true })

// private.html is the built page with an empty root: fill in the head and the text, as scripts/storefrontSeo.ts does at build time.
function renderPage(template: string, page: SeoPage, origin: string, sweets: SeoPage[]) {
  const { canonical, meta, schema } = getHeadFields(page, origin, true)
  const head = [
    `<title>${escape(page.title)}</title>`, `<link rel="canonical" href="${escape(canonical)}">`,
    ...Object.entries(meta).map(([key, value]) => `<meta ${key.startsWith('og:') ? 'property' : 'name'}="${escape(key)}" content="${escape(value)}">`),
    `<script type="application/ld+json" id="store-seo-schema">${JSON.stringify(schema).replace(/</g, '\\u003c')}</script>`,
  ].join('\n')
  const body = `<main><h1>${escape(page.heading)}</h1><p>${escape(page.description)}</p>${sweets.length ? '<h2>Products</h2>' + links(sweets) : ''}</main>` +
    `<div data-nosnippet><nav aria-label="Explore Sri Kanagadhara Sweets">${links(['/', '/shop-all', '/contact', '/stores'].map(path => getSeoPage(path)))}</nav></div>`
  return template.replace(/<title>[^<]*<\/title>(?:\s*<meta (?:name|property)="[^"]*" content="[^"]*">)+/, () => head)
    .replace(/<div id="root"><\/div>\s*<noscript>[\s\S]*?<\/noscript>/, () => `<div id="root"><div class="seo-text">${body}</div></div>`)
    .replace(/(<p class="tl__message">)[^<]*/, (_all, tag: string) => tag + escape(loaderLine(page.path)))
}

// What the live catalogue changes in the built shop: 404 for a page whose product or category is gone, the HTML of one added
// since the build, or no html: then the built files answer.
export function liveSeo(catalog: LiveCatalog, built: { index: string; private: string; sitemap: string; pages: Set<string> }) {
  // The build's own address (VITE_SITE_URL), never the Host header.
  const origin = new URL(built.index.match(/<link rel="canonical" href="([^"]+)"/)![1]).origin
  const listing = sharedListing(catalog)

  return {
    async page(path: string) {
      const match = catalogPath.exec(path)
      if (!match) return
      const [, productSlug, categorySlug, nestedSlug] = match
      const slug = productSlug ?? nestedSlug
      const find = (live: Listing | null) => slug ? live?.products.get(slug) : live?.categories.get(categorySlug)
      let live = await listing()
      // Perhaps the admin added it a moment ago; bots with made-up names still cause only two reads a minute.
      if (live && !find(live)) live = await listing(minute / 2)
      if (!live) return
      // An old list can't know what was added since, so it never makes a 404.
      if (!find(live)) return live.old ? undefined : 404
      // /sweets/<category>/<product> is a second address of /products/<product>: served as before.
      if (nestedSlug) return
      const isBuilt = built.pages.has(path.replace(/\/(?:index\.html)?$/, ''))
      if (productSlug) return { html: isBuilt ? undefined : renderPage(built.private, productPage(live.products.get(productSlug)!), origin, []) }
      const category = live.categories.get(categorySlug)!
      const sweets = [...live.products.values()].filter(product => product.categorySlug === categorySlug)
      return { html: isBuilt ? undefined : renderPage(built.private, categoryPage(category), origin, sweets.map(productPage)),
        // An empty page to a search engine. An old list can't know whether a sweet was added since.
        noindex: !sweets.length && !live.old && category.route !== 'gift-boxes' }
    },

    async sitemap() {
      const live = await listing()
      if (!live) return
      const listed = new Set<string>()
      // A category without a sweet keeps its page (noindex above) but isn't listed.
      const stocked = new Set([...live.products.values()].map(product => product.categorySlug))
      const kept = built.sitemap.split('\n').filter(line => {
        const path = line.match(/<loc>([^<]+)<\/loc>/)?.[1].slice(origin.length)
        const match = path && catalogPath.exec(path)
        if (!match) return true
        listed.add(path)
        return match[1] ? live.products.has(match[1]) : live.categories.has(match[2]) && stocked.has(match[2])
      })
      const added = [...[...live.categories.values()].filter(category => category.route !== 'gift-boxes' && stocked.has(category.slug)).map(categoryPage),
        ...[...live.products.values()].map(productPage)].filter(page => !listed.has(page.path)).map(page => {
        const image = page.image === placeholder ? '' :
          `<image:image><image:loc>${escape(new URL(cloudinaryMedia(page.image), origin).href)}</image:loc></image:image>`
        return `  <url><loc>${escape(new URL(page.path, origin).href)}</loc>${image}</url>`
      })
      kept.splice(kept.indexOf('</urlset>'), 0, ...added)
      return kept.join('\n')
    },
  }
}
