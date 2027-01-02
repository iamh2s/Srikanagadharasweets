import { isAdminPath } from './data/adminRoute'
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import AOS from 'aos'
import {
  useLocation,
  useNavigate as useRouterNavigate,
} from 'react-router-dom'

import { Navbar } from './components/Navbar'
import { AnnouncementBar } from './components/AnnouncementBar'
import { FeatherCursor } from './components/FeatherCursor'
import StoreLoading, { markPageReady, openPageLoader, PageLoader } from './components/StoreLoading'
import { loaderLine } from '../shared/loaderLine'
import { trackersLoaded } from './data/cookiePreference'
import { usePageMetadata } from './usePageMetadata'

import {
  CartDrawer,
  ShoppingOverlays,
  type CartLine,
} from './components/ShoppingOverlays'

import { StoreWelcome } from './components/StoreWelcome'
import { AddedToBagMessage, addedToBagText, type BagMessage } from './components/AddedToBagMessage'
import { overStock, stockFullText } from './data/bagStock'
import { SiteFooter } from './components/SiteFooter'
import { catalogSlug } from '../shared/catalogSlug'
import { fetchSpecialOffers, offerCartProduct, type StorefrontOffers } from './data/specialOfferClient'
import {
  categoryShopPath, defaultCatalogCategories, fetchCatalog, fetchCatalogCategories, isSoldOut, notifyCatalogChanged, productSlug, watchStorefront,
} from './data/catalogClient'
import { ServicePage } from './pages/ServicePage'
import { HomePage } from './pages/HomePage'

import { fetchAnnouncements, storedAnnouncements } from './data/announcementClient'
import { alsoListedIn } from '../shared/sweetIngredients'
import {
  collections,
  products as bundledProducts,
} from './data/storefront'

import type { Product, Weight } from './pages/ModulePages'

import {
  acknowledgeSavedItemsReview,
  loadCart,
  loadWishlist,
  needsSavedItemsReview,
  saveCart,
  saveWishlist,
} from './data/shoppingStorage'

const CustomerCommerce = lazy(() => import('./pages/CustomerCommerce').then(module => ({ default: module.CustomerCommerce })))
const InfoPage = lazy(() => import('./pages/InfoPage').then(module => ({ default: module.InfoPage })))
const AboutPage = lazy(() => import('./pages/AboutPage').then(module => ({ default: module.AboutPage })))
const ProductDetailPage = lazy(() => import('./pages/ProductDetailPage').then(module => ({ default: module.ProductDetailPage })))
const DeliveryPage = lazy(() => import('./pages/DeliveryPage').then(module => ({ default: module.DeliveryPage })))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage').then(module => ({ default: module.NotFoundPage })))
const ModulePages = lazy(() => import('./pages/ModulePages').then(module => ({ default: module.ModulePages })))
const MyCodePage = lazy(() => import('./pages/MyCodePage').then(module => ({ default: module.MyCodePage })))
const AdminPage = lazy(() => import('./pages/AdminPage'))

const commerceRoutes = [
  'account',
  'checkout',
  'payment/status',
  'order-status',
  'track-order',
  'account/orders',
  'account/addresses',
]

const supportRoutes = [
  'faq',
  'shipping',
  'returns',
  'privacy',
  'cookies',
  'terms',
  'grievance',
  'bulk-enquiry',
  'festival-preorders',
]

// Contact and every help topic share one page.
const infoRoutes = ['contact', ...supportRoutes]

const serviceRoutes = [
  'maintenance',
  '500',
]

const aliases = new Map([
  ['about', 'our-story'],
  ['bulk-orders', 'bulk-enquiry'],
  ['savouries', 'sweets'], // the shop sells only sweets
  ['stores', 'contact'], // nobody can visit the shop
  ['search', 'shop-all'],
  ['account/wishlist', 'shop-all'],
  ['policies/shipping', 'shipping'],
  ['policies/returns', 'returns'],
  ['policies/privacy', 'privacy'],
  ['policies/cookies', 'cookies'],
  ['policies/terms', 'terms'],
  ['policies/grievance', 'grievance'],
])

const knownRoutes = [
  ...commerceRoutes,
  ...supportRoutes,
  ...serviceRoutes,
  'cart',
  'shop-all',
  'special-offers',
  'sweets',
  'gift-boxes',
  'our-story',
  'contact',
  'tamil-nadu-sweets-delivery',
  'my-code',
]

// Mounts only once the page's code has loaded: a lazy page that is still loading keeps it suspended.
function PageReady({ id }: { id: string }) {
  useLayoutEffect(() => markPageReady(id), [id])
  return null
}

// skip: the page scrolls to its own section (the info page).
function RouteScroll({ skip }: { skip: boolean }) {
  const location = useLocation()
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      AOS.refreshHard()

      if (skip || location.state?.preserveCatalogScroll) {
        return
      }

      const target = location.hash
        ? document.getElementById(location.hash.slice(1))
        : null

      if (target) {
        target.focus({ preventScroll: true })

        target.scrollIntoView({
          behavior: 'instant',
        })
      } else {
        window.scrollTo({
          top: 0,
          behavior: 'instant',
        })
      }
    })

    return () => window.cancelAnimationFrame(frame)
  }, [
    location.key,
    location.hash,
    location.state,
    skip,
  ])
  return null
}

const useCatalogApi = import.meta.env.VITE_CATALOG_API_ENABLED !== '0'

function App() {
  const location = useLocation()
  const routerNavigate = useRouterNavigate()
  const currentRoute = location.pathname.replace(/^\/+|\/+$/g, '')
  const isAdminRoute = isAdminPath(location.pathname)

  // The bar never waits for the API: the last list this browser saw (or the standard one), then the saved list, once per page load.
  const [announcements, setAnnouncements] = useState(storedAnnouncements)
  const announcementsLoaded = useRef(false)
  useEffect(() => {
    if (isAdminRoute || announcementsLoaded.current) return
    announcementsLoaded.current = true
    fetchAnnouncements().then(setAnnouncements).catch(() => { /* keep what the bar shows */ })
  }, [isAdminRoute])

  const [products, setProducts] = useState(useCatalogApi ? [] : bundledProducts)
  const [categories, setCategories] = useState(defaultCatalogCategories)
  const [catalogStatus, setCatalogStatus] = useState<'loading' | 'ready' | 'failed'>(useCatalogApi ? 'loading' : 'ready')
  const hasLiveCatalog = useRef(!useCatalogApi)

  useEffect(() => {
    if (isAdminRoute || !useCatalogApi) return
    return watchStorefront((signal, cache) => Promise.all([fetchCatalog(signal, undefined, false, cache), fetchCatalogCategories(signal, cache)]).then(([items, nextCategories]) => {
        if (signal.aborted) return
        const firstLoad = !hasLiveCatalog.current
        hasLiveCatalog.current = true
        const stored = firstLoad ? loadCart(items) : []
        const live = new Map(items.map(product => [product.id, product]))
        setCart(current => [
          ...current.flatMap(line => {
            if (line.product.id < 0) return [line]
            const product = live.get(line.product.id)
            return product ? [{ ...line, product }] : []
          }),
          ...stored.filter(saved => !current.some(line => line.product.id === saved.product.id && line.weight === saved.weight)),
        ])
        setWishlist(current => current.filter(id => live.has(id)))
        setProducts(items)
        setCategories(nextCategories)
        setCatalogStatus('ready')
      }).catch(() => {
        if (!signal.aborted && !hasLiveCatalog.current) setCatalogStatus('failed')
      }))
  }, [isAdminRoute, location.pathname])

  // ROUTE RESOLUTION
  // =====================================

  const detailProduct = products.find(product => {
    const slug = productSlug(product)
    const original = bundledProducts.find(item => item.id === product.id)
    return currentRoute === `products/${slug}` ||
      currentRoute === `sweets/${product.categorySlug ?? catalogSlug(product.category)}/${slug}` ||
      (original && currentRoute === `sweets/${catalogSlug(original.category)}/${slug}`)
  })

  const category = categories.find(item =>
    currentRoute === categoryShopPath(item) || currentRoute === 'sweets/' + item.slug,
  )

  let page = aliases.get(currentRoute) ?? currentRoute

  if (!currentRoute) {
    page = 'home'
  } else if (isAdminRoute) {
    page = 'admin'
  } else if (detailProduct) {
    page = 'product'
  } else if (category) {
    page =
      category.route === 'gift-boxes'
        ? 'gift-boxes'
        : 'shop-all'
  } else if (
    /^orders\/[^/]+\/confirmation$|^account\/orders\/[^/]+$/.test(
      currentRoute,
    )
  ) {
    page = 'order-status'
  } else if (/^festival\/[^/]+$/.test(currentRoute)) {
    page = 'festival-preorders'
  } else if (!knownRoutes.includes(page)) {
    page = 'not-found'
  }

  const needsCatalog = currentRoute.startsWith('products/') || currentRoute.startsWith('sweets/') ||
    ['shop-all', 'sweets', 'cart', 'checkout', 'account/wishlist'].includes(page)
  const params = new URLSearchParams(location.search)

  const catalogSearch =
    page === 'shop-all'
      ? (params.get('q') ?? '').trim()
      : ''

  const wishlistOnly =
    page === 'shop-all' &&
    (
      params.get('wishlist') === '1' ||
      currentRoute === 'account/wishlist'
    )

  // =====================================
  // SHOPPING STATES
  // =====================================

  const [weights, setWeights] =
    useState<Record<number, Weight>>({})

  const [cart, setCart] =
    useState<CartLine[]>(loadCart)

  const [wishlist, setWishlist] =
    useState<number[]>(loadWishlist)

  const [cartOpen, setCartOpen] = useState(false)
  const [bagMessage, setBagMessage] = useState<BagMessage | null>(null)
  const [savedItemsReview, setSavedItemsReview] = useState(needsSavedItemsReview)
  const [searchOpen, setSearchOpen] = useState(false)

  const [activeProduct, setActiveProduct] =
    useState<Product | null>(null)

  // =====================================
  // SEO AND DOCUMENT TITLE
  // =====================================

  usePageMetadata(location.pathname, location.search, detailProduct, category)

  // =====================================
  // LOCAL STORAGE
  // =====================================

  const offersLoaded = useRef(false)
  const [offerFeed, setOfferFeed] = useState<StorefrontOffers>({ items: [], status: 'loading' })
  useEffect(() => {
    if (isAdminRoute) return
    return watchStorefront((signal, cache) => fetchSpecialOffers(signal, cache).then(offers => {
        if (signal.aborted) return
        setOfferFeed({ items: offers, status: 'ready' })
        const catalog = offers.flatMap(offer => {
          const product = offerCartProduct(offer)
          return product ? [product] : []
        })
        const stored = offersLoaded.current ? [] : loadCart(catalog)
        offersLoaded.current = true
        const currentOffers = new Map(catalog.map(product => [product.id, product]))
        setCart(current => [
          ...current.flatMap(line => {
            if (line.product.id > 0) return [line]
            const product = currentOffers.get(line.product.id)
            return product ? [{ ...line, product }] : []
          }),
          ...stored.filter(saved => !current.some(line => line.product.id === saved.product.id)),
        ])
      }).catch(reason => {
        if (signal.aborted) return
        const error = reason instanceof Error ? reason.message : 'Offers could not be loaded.'
        setOfferFeed(current => current.status === 'ready' ? current : { items: [], status: 'failed', error })
      }))
  }, [isAdminRoute, location.pathname])
  useEffect(() => saveCart(cart, !hasLiveCatalog.current, !offersLoaded.current), [cart])
  // A placed order that needs no payment now (a "Shop confirms" zone, R16) empties the bag.
  useEffect(() => {
    const clear = () => setCart([])
    window.addEventListener('sks-order-placed', clear)
    return () => window.removeEventListener('sks-order-placed', clear)
  }, [])
  useEffect(() => saveWishlist(wishlist), [wishlist])

  // =====================================
  // AOS ANIMATIONS
  // =====================================

  useEffect(() => {
    AOS.init({
      duration: 750,
      easing: 'ease-out-cubic',
      offset: 75,
      once: false,
      mirror: true,
      disable: () =>
        window.matchMedia(
          '(prefers-reduced-motion: reduce)',
        ).matches,
    })
  }, [])

  // =====================================
  // NAVIGATION
  // =====================================

  const navigate = (path: string) => {
    setSearchOpen(false)

    routerNavigate(
      path === '/' || path === 'home'
        ? '/'
        : `/${path.replace(/^\/+/, '')}`,
    )
  }

  const navigateFromBar = (path: string) => {
    openPageLoader(path)
    navigate(path)
  }

  const showCatalog = (query = '') => {
    setCartOpen(false)
    navigate(`shop-all${query}#catalog`)
  }

  // =====================================
  // CART CALCULATIONS
  // =====================================

  const cartCount = cart.reduce(
    (total, item) => total + item.quantity,
    0,
  )

  const cartTotal = cart.reduce(
    (total, item) =>
      total +
      item.product.prices[item.weight] *
        item.quantity,
    0,
  )

  // =====================================
  // ADD TO CART
  // =====================================

  const addToCart = (
    product: Product,
    weight: Weight,
  ) => {
    const currentProduct = product.id < 0
      ? offerFeed.items.flatMap(offer => offerCartProduct(offer) ?? []).find(item => item.id === product.id)
      : products.find(item => item.id === product.id)
    if (!currentProduct || isSoldOut(currentProduct, weight)) return false
    // The bag already holds all that is left of a limited sweet: say so instead of adding.
    if (overStock(cart, currentProduct, weight)) {
      setBagMessage(current => ({ id: (current?.id ?? 0) + 1, text: stockFullText(cart, currentProduct), refused: true }))
      setActiveProduct(null)
      return false
    }
    setCart(current => {
      if (overStock(current, currentProduct, weight)) return current
      const existing = current.find(
        line =>
          line.product.id === product.id &&
          line.weight === weight,
      )

      if (existing) {
        return current.map(line =>
          line === existing
            ? {
                ...line,
                quantity: line.quantity + 1,
              }
            : line,
        )
      }

      return [
        ...current,
        {
          product: currentProduct,
          weight,
          quantity: 1,
        },
      ]
    })

    // The bag no longer opens on add (its modal drawer would cover the message); the nav bag button opens it.
    setBagMessage(current => ({ id: (current?.id ?? 0) + 1, text: addedToBagText(currentProduct, weight) }))
    setActiveProduct(null)
    return true
  }

  // =====================================
  // UPDATE CART QUANTITY
  // =====================================

  const updateQuantity = (
    productId: number,
    weight: Weight,
    change: number,
  ) => {
    setCart(current =>
      current
        .map(line =>
          line.product.id === productId &&
          line.weight === weight &&
          (change < 0 || (!isSoldOut(line.product, weight) && !overStock(current, line.product, weight)))
            ? {
                ...line,
                quantity: line.quantity + change,
              }
            : line,
        )
        .filter(line => line.quantity > 0),
    )
  }

  // =====================================
  // WISHLIST
  // =====================================

  const toggleWishlist = (id: number) => {
    setWishlist(current =>
      current.includes(id)
        ? current.filter(
            productId => productId !== id,
          )
        : [...current, id],
    )
  }

  // =====================================
  // LOADER RENDERING
  // =====================================

  // ADMIN PAGE
  // =====================================

  if (page === 'admin') {
    // A tracker started on the shop must never see the dashboard; configureAnalytics is already reloading the page.
    if (trackersLoaded()) return null
    return (
      <Suspense fallback={<StoreLoading line="Opening the admin page" />}>
        <AdminPage />
      </Suspense>
    )
  }

  // =====================================
  // MAIN WEBSITE
  // =====================================

  return (
    <>
      <PageLoader />

      <div
        className={`site-shell page-${page}`}
        id={page === 'home' ? 'home' : 'app'}
      >
        {/* Moves focus without changing the URL, so the router's hash scrolling is not triggered. */}
        <a className="skip-link" href="#main-content" onClick={event => { event.preventDefault(); document.getElementById('main-content')?.focus() }}>
          Skip to content
        </a>

        <AnnouncementBar
          messages={announcements}
        />

        <Navbar
          page={page}
          products={products}
          categories={categories}
          cartCount={cartCount}
          wishlistCount={wishlist.length}
          wishlistOnly={wishlistOnly}
          searchOpen={searchOpen}
          searchQuery={catalogSearch}
          onNavigate={navigateFromBar}
          onSearchToggle={() => {
            setSearchOpen(open => !open)
          }}
          onSearchSubmit={query => {
            showCatalog(
              query
                ? `?${new URLSearchParams({
                    q: query,
                  })}`
                : '',
            )
          }}
          onWishlistToggle={() =>
            showCatalog(
              wishlistOnly ? '' : '?wishlist=1',
            )
          }
          onCartOpen={() =>
            page === 'cart'
              ? window.scrollTo({ top: 0 })
              : (setBagMessage(null), setCartOpen(true))
          }
        />

        <main id="main-content" tabIndex={-1}>
          {savedItemsReview && (
            <aside className="saved-items-review" aria-label="Saved items update">
              <p>Some saved items could not be restored after the catalog update. Please add those items again from the shop.</p>
              <button type="button" className="text-link" onClick={() => {
                acknowledgeSavedItemsReview()
                setSavedItemsReview(false)
              }}>Dismiss</button>
            </aside>
          )}
          <Suspense fallback={<StoreLoading inline line={loaderLine(currentRoute)} />}>
          <RouteScroll skip={infoRoutes.includes(page)} />
          <PageReady key={location.key} id={location.key} />
          {catalogStatus !== 'ready' && needsCatalog ? (
            catalogStatus === 'loading' ? <StoreLoading inline line={loaderLine(currentRoute)} /> :
              <section className="module-content-wrap">
                <h1>Catalog unavailable</h1>
                <p>Current products and prices could not be loaded.</p>
                <button className="button button-primary" type="button" onClick={() => {
                  setCatalogStatus('loading')
                  notifyCatalogChanged()
                }}>Try again</button>
              </section>
          ) : detailProduct ? (
            <ProductDetailPage
              product={detailProduct}
              weight={
                weights[detailProduct.id] ?? '250g'
              }
              onWeightChange={weight =>
                setWeights(current => ({
                  ...current,
                  [detailProduct.id]: weight,
                }))
              }
              onAdd={() =>
                addToCart(
                  detailProduct,
                  weights[detailProduct.id] ?? '250g',
                )
              }
            />
          ) : commerceRoutes.includes(page) ? (
            <CustomerCommerce
              key={currentRoute}
              page={page}
              cart={cart}
              cartTotal={cartTotal}
              products={products}
              addToCart={addToCart}
              updateQuantity={updateQuantity}
            />
          ) : infoRoutes.includes(page) ? (
            <InfoPage page={page} />
          ) : page === 'tamil-nadu-sweets-delivery' ? (
            <DeliveryPage />
          ) : page === 'our-story' ? (
            <AboutPage />
          ) : page === 'my-code' ? (
            <MyCodePage />
          ) : serviceRoutes.includes(page) ? (
            <ServicePage page={page} />
          ) : page === 'cart' ? (
            <CartDrawer
              standalone
              cart={cart}
              cartCount={cartCount}
              cartTotal={cartTotal}
              onUpdateQuantity={updateQuantity}
              onBrowse={() => showCatalog()}
              onClose={() => showCatalog()}
            />
          ) : page === 'not-found' ? (
            <NotFoundPage />
          ) : page !== 'home' ? (
            <ModulePages
              page={page}
              offerFeed={offerFeed}
              categories={categories}
              products={
                category
                  ? products.filter(
                      item =>
                        (item.categorySlug ?? catalogSlug(item.category)) === category.slug || alsoListedIn(category.slug, productSlug(item)),
                    )
                  : products
              }
              collections={collections}
              catalogSearch={catalogSearch}
              wishlistOnly={wishlistOnly}
              weights={weights}
              wishlist={wishlist}
              onWeightChange={(productId, weight) =>
                setWeights(current => ({
                  ...current,
                  [productId]: weight,
                }))
              }
              onAddToCart={addToCart}
              onViewProduct={setActiveProduct}
              onToggleWishlist={toggleWishlist}
              onNavigate={navigate}
            />
          ) : (
            <HomePage
              categories={categories}
              offerFeed={offerFeed}
              products={products}
              wishlist={wishlist}
              toggleWishlist={toggleWishlist}
              weights={weights}
              setWeights={setWeights}
              setActiveProduct={setActiveProduct}
              addToCart={addToCart}
              navigate={navigate}
            />
          )}
          </Suspense>
        </main>

        <SiteFooter onNavigate={navigate} />
        <StoreWelcome page={page} />

        <AddedToBagMessage message={bagMessage} onClose={() => setBagMessage(null)} />

        <ShoppingOverlays
          cartOpen={cartOpen}
          cart={cart}
          cartCount={cartCount}
          cartTotal={cartTotal}
          onClose={() => setCartOpen(false)}
          onUpdateQuantity={updateQuantity}
          onBrowse={() => showCatalog()}
          activeProduct={activeProduct ? products.find(item => item.id === activeProduct.id) ?? null : null}
          weights={weights}
          onCloseProduct={() =>
            setActiveProduct(null)
          }
          onWeightChange={(productId, weight) =>
            setWeights(current => ({
              ...current,
              [productId]: weight,
            }))
          }
          onAddToCart={addToCart}
        />
      </div>

      <FeatherCursor />
    </>
  )
}

export default App
