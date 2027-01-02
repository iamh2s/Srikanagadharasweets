import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadEnv, type Plugin } from 'vite'
import { assortedSweetsOffer, catalogProducts, categories } from '../shared/catalog'
import { catalogSlug } from '../shared/catalogSlug'
import { getSeoPage, publicPages, seoAliases, sweetLines } from '../shared/seo'
import { defaultSiteOrigin, getHeadFields } from '../shared/seoHead'
import { legalLine, phoneHoursText, storeAddress, storeEmail, storePhone, internationalPhone } from '../shared/storeLocation'
import { isCurrent, topics } from '../shared/supportTopics'
import { alsoListedIn, ingredientLines, kitchenLine } from '../shared/sweetIngredients'
import { deliveryPage } from '../shared/deliveryPage'
import { sweetsStory } from '../shared/storyPage'
import { cloudinaryMedia, firstHomeSlide, heroImageSources } from '../shared/cloudinaryMedia'
import { loaderLine } from '../shared/loaderLine'

type Page = ReturnType<typeof getSeoPage>

function escape(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function link(path: string, label: string) {
  return `<a href="${escape(path)}">${escape(label)}</a>`
}

function linkList(items: { path: string; heading: string }[]) {
  return `<ul>${items.map(item => `<li>${link(item.path, item.heading)}</li>`).join('')}</ul>`
}

const productPath = (name: string) => '/products/' + catalogSlug(name)
const categoryPath = (item: typeof categories[number]) =>
  item.route === 'gift-boxes' ? '/gift-boxes' : '/sweets/' + catalogSlug(item.name)

// The picture of a category or a product. Milk Cake has no photograph yet (see seo.ts), so none is claimed for it.
function pictureOf(path: string) {
  const picture = categories.find(item => categoryPath(item) === path)?.image ?? catalogProducts.find(item => productPath(item.name) === path)?.image
  return picture === '/products/milk-cake.webp' ? undefined : picture
}

// https://llmstxt.org: a plain summary of the shop for AI readers, from the same data as the pages.
function llmsText(origin: string) {
  const url = (path: string) => new URL(path, origin).href
  const answer = (question: string) => topics.faq.entries.find(([asked]) => asked === question)![1]
  const shopQuestion = 'Do you have a shop I can visit?'
  return [
    '# Sri Kanagadhara Sweets', '',
    `> Traditional Indian sweets from Ambur, Tamil Nadu, delivered all over Tamil Nadu and India by courier. Also called Kanagadhara Sweets. ${legalLine}`, '',
    '## Contact', '', `${shopQuestion} ${answer(shopQuestion)}`, '', `- Business address: ${storeAddress}`, `- ${phoneHoursText}`, `- Phone: ${storePhone}`, `- Email: ${storeEmail}`, '',
    '## How to order', '', answer('How do I order?'), '',
    '## Delivery', '', answer('Do you deliver all over Tamil Nadu and India?'), '',
    '## Sweets', '', `Pack sizes and ingredients are listed here. Prices can change: see the page of each sweet. ${kitchenLine}`, '',
    ...catalogProducts.map(product => `- [${product.name}](${url(productPath(product.name))}): ${
      Object.keys(product.prices).join(', ')}. ${ingredientLines(catalogSlug(product.name)).slice(0, 2).join(' ')}`), '',
    '## Pages', '',
    ...publicPages.filter(page => page.indexable && !page.path.startsWith('/products/')).map(page => `- [${page.heading}](${url(page.path)})`),
  ].join('\n') + '\n'
}

function sweetLine(slug: string) {
  const line = sweetLines[slug]
  if (!line) return ''
  const more = line.link ? ` ${link(productPath(line.link), line.link)}${escape(line.after ?? '.')}` : ''
  const question = line.question ? `<h2>${escape(line.question[0])}</h2><p>${escape(line.question[1])}</p>` : ''
  return `<p>${escape(line.text)}${more}</p>${question}`
}

function renderBody(page: Page) {
  const product = catalogProducts.find(item => productPath(item.name) === page.path)
  const category = categories.find(item => categoryPath(item) === page.path)
  const topic = topics[page.path.slice(1)]
  let details = ''
  if (page.path === deliveryPage.path) {
    const section = (heading: string, body: string) => `<section><h2>${escape(heading)}</h2>${body}</section>`
    const text = (value: string) => `<p>${escape(value)}</p>`
    details = `<p>${link('/shop-all', 'Shop more sweets')}</p>` +
      section('How to order and pay', text(deliveryPage.order) + `<p>${link('tel:' + internationalPhone, 'Call ' + storePhone)} · ${link('/contact', 'Contact the shop')}</p>`) +
      section('Delivery', text(deliveryPage.delivery) + text(deliveryPage.time) + text(deliveryPage.cities) + `<p>${link('/shipping', 'Delivery details')}</p>`) +
      deliveryPage.questions.map(([question, answer]) => section(question, text(answer))).join('')
  } else if (['/contact', '/'].includes(page.path)) {
    const shop = `<address>Business address: ${escape(storeAddress)}<br>${link('tel:' + internationalPhone, 'Call ' + storePhone)}</address><p>${escape(phoneHoursText)}</p>`
    // On the home page only the description may become the text under a Google result; data-nosnippet counts on div, span and section.
    details = page.path === '/' ? `<div data-nosnippet>${shop}</div>` : shop
  } else if (page.path === '/our-story') {
    details = `<h2>${escape(sweetsStory.heading)}</h2><p>${escape(sweetsStory.text)}</p>`
  } else if (topic) {
    const sections = topic.entries.filter(isCurrent).map(([heading, text, id, until]) =>
      `<section${id ? ` id="${id}"` : ''}${until ? ` data-until="${until}"` : ''}><h2>${escape(heading)}</h2><p>${escape(text)}</p></section>`)
    const delivery = page.path === '/shipping' ? `<p>${link(deliveryPage.path, deliveryPage.heading)}</p>` : ''
    details = `<p>${escape(topic.intro)}</p>${delivery}${sections.join('')}<p>${link('/contact', 'Contact the shop')}</p>`
  } else if (product) {
    const packs = Object.entries(product.prices).map(([weight, price]) =>
      `<li>${escape(weight)} — ₹${price}</li>`).join('')
    details = `${sweetLine(catalogSlug(product.name))}<h2>Pack sizes and indicative prices</h2><ul>${packs}</ul>` +
      '<h2>Ingredients and allergens</h2>' + ingredientLines(catalogSlug(product.name)).map(text => `<p>${escape(text)}</p>`).join('')
  } else if (page.path === '/gift-boxes') {
    details = `<h2>${escape(assortedSweetsOffer.title)}</h2><p>${escape(assortedSweetsOffer.description)}</p><p>₹${
      assortedSweetsOffer.price} · ${link('/special-offers', 'See the offer')} · ${link('tel:' + internationalPhone, 'Call ' + storePhone)}</p>`
  } else if (page.path === '/special-offers') {
    details = `<h2>${escape(assortedSweetsOffer.title)}</h2><p>${escape(assortedSweetsOffer.description)}</p><p>${
      escape(assortedSweetsOffer.details)}</p><p>₹${assortedSweetsOffer.price} · ${link('tel:' + internationalPhone, 'Call ' + storePhone)}</p>`
  } else if (category || ['/shop-all', '/sweets'].includes(page.path)) {
    const rows = catalogProducts.filter(item => category ? item.category === category.name || alsoListedIn(catalogSlug(category.name), catalogSlug(item.name)) :
      page.path === '/shop-all' || item.category.includes('Sweet'))
    if (category) details = sweetLine(catalogSlug(category.name))
    if (rows.length) details += '<h2>Products</h2>' + linkList(rows.map(item => ({ path: productPath(item.name), heading: item.name })))
    if (page.path === '/shop-all') details += '<h2>Shop by category</h2>' + linkList(categories.map(item => ({path: categoryPath(item), heading: item.name})))
  }

  const navigation = page.path === '/' ? publicPages.filter(item => !item.path.startsWith('/products/')) :
    publicPages.filter(item => ['/', '/shop-all', '/contact'].includes(item.path) && item.path !== page.path)
  return `<main><h1>${escape(page.heading)}</h1><p>${escape(page.description)}</p>${details}</main><div data-nosnippet><nav aria-label="Explore Sri Kanagadhara Sweets">${linkList(navigation)}</nav></div>`
}

function renderPage(template: string, page: Page, origin: string, genericPrivate = false) {
  const { canonical, meta, schema } = getHeadFields(page, origin)
  const elements = [`<title>${escape(page.title)}</title>`]
  if (page.path === '/' && !genericPrivate) {
    const { src, srcSet, sizes } = heroImageSources(firstHomeSlide)
    const responsive = srcSet ? ` imagesrcset="${escape(srcSet)}" imagesizes="${sizes}"` : ''
    elements.push(`<link rel="preload" as="image" href="${escape(src)}"${responsive} fetchpriority="high">`)
  }
  if (!genericPrivate && canonical) elements.push(`<link rel="canonical" href="${escape(canonical)}">`)
  for (const [key, value] of Object.entries(meta)) {
    if (genericPrivate && key === 'og:url') continue
    elements.push(`<meta ${key.startsWith('og:') ? 'property' : 'name'}="${escape(key)}" content="${escape(value)}">`)
  }
  if (schema) {
    elements.push(`<script type="application/ld+json" id="store-seo-schema">${JSON.stringify(schema).replace(/</g, '\\u003c')}</script>`)
  }
  // In #root, not <noscript>: many AI readers drop noscript. private.html and 404 keep theirs in noscript.
  const inRoot = !genericPrivate && publicPages.some(item => item.path === page.path)
  const body = renderBody(page)
  return template.replace(/<!--seo-head-->[\s\S]*?<!--\/seo-head-->/, () => elements.join('\n'))
    .replace(/<div id="root"><\/div>(\s*)<noscript><!--storefront-fallback--><\/noscript>/, (_all, space: string) => inRoot
      ? `<div id="root"><div class="seo-text">${body}</div></div>`
      : `<div id="root"></div>${space}<noscript>${body}</noscript>`)
    .replace('<!--loader-line-->', () => escape(loaderLine(genericPrivate ? '/' : page.path)))
}

export function storefrontSeo(): Plugin {
  let origin: string
  return {
    name: 'storefront-seo',
    enforce: 'post',
    configResolved(config) {
      const site = loadEnv(config.mode, config.envDir, 'VITE_').VITE_SITE_URL
      // Every shop build must name its own origin; only the dev and preview servers fall back.
      const build = config.command === 'build'
      const url = URL.canParse(site || defaultSiteOrigin) ? new URL(site || defaultSiteOrigin) : null
      if ((build && !site) || !url || !(build ? ['https:'] : ['http:', 'https:']).includes(url.protocol) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error(build
          ? `Production builds need VITE_SITE_URL set to the shop's https origin, for example https://srikanagadharasweets.shakshagroupllp.in (got "${site ?? ''}"). See .env.example.`
          : 'VITE_SITE_URL must be an absolute HTTP(S) origin.')
      }
      origin = url.origin
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const index = bundle['index.html']
        if (index?.type !== 'asset' || typeof index.source !== 'string') throw new Error('Missing built storefront HTML.')
        const template = index.source
        if (!template.includes('<!--seo-head-->') || !template.includes('<!--/seo-head-->') || !/<div id="root"><\/div>\s*<noscript><!--storefront-fallback--><\/noscript>/.test(template)) {
          throw new Error('Missing storefront SEO template markers.')
        }
        const emit = (fileName: string, source: string) => this.emitFile({ type: 'asset', fileName, source })
        const emitRoute = (path: string, page: Page) => {
          const html = renderPage(template, page, origin)
          if (path === '/') index.source = html
          else emit(path.slice(1) + '/index.html', html)
        }
        for (const page of publicPages) emitRoute(page.path, page)
        for (const alias of Object.keys(seoAliases)) emitRoute(alias, getSeoPage(alias))
        const privateShell = {
          ...getSeoPage('/account'),
          title: 'Sri Kanagadhara Sweets',
          heading: 'Sri Kanagadhara Sweets',
          description: 'Enable JavaScript to use this part of the storefront.',
        }
        emit('private.html', renderPage(template, privateShell, origin, true))
        emit('404.html', renderPage(template, getSeoPage('/404'), origin))
        const urls = publicPages.filter(page => page.indexable).map(page => {
          const picture = pictureOf(page.path)
          const image = picture ? `<image:image><image:loc>${escape(new URL(cloudinaryMedia(picture), origin).href)}</image:loc></image:image>` : ''
          return `  <url><loc>${escape(new URL(page.path, origin).href)}</loc>${image}</url>`
        })
        emit('sitemap.xml', '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' + urls.join('\n') + '\n</urlset>\n')
        emit('llms.txt', llmsText(origin))
        emit('robots.txt', `User-agent: *\nDisallow: /api/\nSitemap: ${origin}/sitemap.xml\n`)
        // Google Search Console: ties the site to the shop's Google account. Public by design; keep it, Google checks again.
        emit('google59f36804e7d22b3d.html', 'google-site-verification: google59f36804e7d22b3d.html')
        // IndexNow (Bing, and through it ChatGPT search and Copilot): public by design, it shows the page list comes from this site.
        const indexNowFile = '7c1e94b2d5f84a63a0b9e27d416fc358'
        emit(indexNowFile + '.txt', indexNowFile)
      },
    },
    configurePreviewServer(server) {
      const dist = resolve(server.config.root, server.config.build.outDir)
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next()
        const { pathname, search } = new URL(req.url || '/', 'http://localhost')
        if (/^\/(api|assets|brand|products\/[^/]+\.[^/]+|Video)(\/|$)/.test(pathname) || /\.[^/]+$/.test(pathname)) return next()
        const page = getSeoPage(pathname, search)
        const path = pathname.replace(/\/+$/, '') || '/'
        const existing = publicPages.some(item => item.path === path) || Object.hasOwn(seoAliases, path)
        if (existing) {
          if (!page.indexable) res.setHeader('X-Robots-Tag', 'noindex, follow')
          req.url = (path === '/' ? '' : path) + '/index.html' + search
          return next()
        }
        const missing = page.path === '/404'
        const fallback = missing ? '404.html' : page.indexable ? page.path.slice(1) + '/index.html' : 'private.html'
        try {
          const html = await readFile(resolve(dist, fallback))
          if (!page.indexable) res.setHeader('X-Robots-Tag', 'noindex, follow')
          res.writeHead(missing ? 404 : 200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(req.method === 'HEAD' ? undefined : html)
        } catch (error) { next(error) }
      })
    },
  }
}
