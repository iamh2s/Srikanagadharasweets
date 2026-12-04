import { isAdminPath } from './data/adminRoute'
import {
  lazy,
  Suspense,
  useEffect,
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
import { ContactShortcut } from './components/ContactShortcut'
import { FeatherCursor } from './components/FeatherCursor'
import TraditionalLoader from './components/TraditionalLoader'
import StoreLoading from './components/StoreLoading'
import { usePageMetadata } from './usePageMetadata'

import {
  CartDrawer,
  ShoppingOverlays,
  type CartLine,
} from './components/ShoppingOverlays'

import { StoreWelcome } from './components/StoreWelcome'
import { SiteFooter } from './components/SiteFooter'
import { catalogSlug } from '../shared/catalogSlug'
import { fetchSpecialOffers, offerCartProduct, type StorefrontOffers } from './data/specialOfferClient'
import { catalogChangeKey, fetchCatalog, productSlug } from './data/catalogClient'
import { ServicePage } from './pages/ServicePage'
import { HomePage } from './pages/HomePage'

import {
  announcementMessages,
  categories,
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
const CustomerSupport = lazy(() => import('./pages/CustomerSupport').then(module => ({ default: module.CustomerSupport })))
const ProductDetailPage = lazy(() => import('./pages/ProductDetailPage').then(module => ({ default: module.ProductDetailPage })))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage').then(module => ({ default: module.NotFoundPage })))
const ModulePages = lazy(() => import('./pages/ModulePages').then(module => ({ default: module.ModulePages })))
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
  'terms',
  'grievance',
  'bulk-enquiry',
  'festival-preorders',
]

const serviceRoutes = [
  'stores',
  'maintenance',
  '500',
]

const aliases = new Map([
  ['about', 'our-story'],
  ['bulk-orders', 'bulk-enquiry'],
  ['search', 'shop-all'],
  ['account/wishlist', 'shop-all'],
  ['policies/shipping', 'shipping'],
  ['policies/returns', 'returns'],
  ['policies/privacy', 'privacy'],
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
  'savouries',
  'gift-boxes',
  'our-story',
  'contact',
]

function RouteScroll() {
  const location = useLocation()
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      AOS.refreshHard()

      if (location.state?.preserveCatalogScroll) {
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
  ])
  return null
}

function App() {
  const location = useLocation()
  const routerNavigate = useRouterNavigate()
  const footerRef = useRef<HTMLElement>(null)
  const currentRoute = location.pathname.replace(/^\/+|\/+$/g, '')
  const isAdminRoute = isAdminPath(location.pathname)

  const [products, setProducts] = useState(bundledProducts)
  const hasLiveCatalog = useRef(false)

  useEffect(() => {
    if (isAdminRoute || (import.meta.env.VITE_CATALOG_API_ENABLED !== '1' &&
        !['localhost', '127.0.0.1'].includes(window.location.hostname))) return
    let request: AbortController | undefined
    const refresh = () => {
      request?.abort()
      const pending = new AbortController()
      request = pending
      fetchCatalog(pending.signal).then(items => {
        if (pending.signal.aborted) return
        const firstLoad = !hasLiveCatalog.current
        hasLiveCatalog.current = true
        const stored = firstLoad ? loadCart(items).filter(line => !bundledProducts.some(product => product.id === line.product.id)) : []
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
      }).catch(() => { /* Keep the last usable catalog while the API is unavailable. */ })
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === catalogChangeKey) refresh()
    }
    refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', onStorage)
    window.addEventListener(catalogChangeKey, refresh)
    return () => {
      request?.abort()
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(catalogChangeKey, refresh)
    }
  }, [isAdminRoute])

  // =====================================
  // TRADITIONAL PAGE LOADING SYSTEM
  // =====================================

  const previousPath = useRef(location.pathname)
  const [introKey, setIntroKey] = useState<string | null>(null)

  // ROUTE RESOLUTION
  // =====================================

  const detailProduct = products.find(product => {
    const slug = productSlug(product)
    const original = bundledProducts.find(item => item.id === product.id)
    return currentRoute === `products/${slug}` ||
      currentRoute === `sweets/${product.categorySlug ?? catalogSlug(product.category)}/${slug}` ||
      (original && currentRoute === `sweets/${catalogSlug(original.category)}/${slug}`)
  })

  const category = categories.find(
    item =>
      currentRoute ===
      `sweets/${catalogSlug(item.name)}`,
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

  // =====================================
  useEffect(() => {
    if (previousPath.current === location.pathname) return
    previousPath.current = location.pathname
    const usesIntro = page === 'home' || page === 'special-offers' || page === 'our-story'
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    setIntroKey(usesIntro && !reducedMotion ? location.key : null)
  }, [location.key, location.pathname, page])

  const showIntro = introKey === location.key
  useEffect(() => {
    document.documentElement.dataset.pageReady = String(!showIntro)
    window.dispatchEvent(new Event(showIntro ? 'site:loader-start' : 'site:loader-complete'))
  }, [showIntro])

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
  const [savedItemsReview, setSavedItemsReview] = useState(needsSavedItemsReview)
  const [searchOpen, setSearchOpen] = useState(false)

  const [activeProduct, setActiveProduct] =
    useState<Product | null>(null)

  // =====================================
  // SEO AND DOCUMENT TITLE
  // =====================================

  usePageMetadata(location.pathname, location.search)

  // =====================================
  // LOCAL STORAGE
  // =====================================

  const offersLoaded = useRef(false)
  const [offerFeed, setOfferFeed] = useState<StorefrontOffers>({ items: [], status: 'loading' })
  const offerPage = page === 'home' || page === 'special-offers' ? page : null
  useEffect(() => {
    if (isAdminRoute) return
    let request: AbortController | undefined
    function refreshOffers() {
      request?.abort()
      const pending = new AbortController()
      request = pending
      fetchSpecialOffers(pending.signal).then(offers => {
        if (pending.signal.aborted) return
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
        if (pending.signal.aborted) return
        const error = reason instanceof Error ? reason.message : 'Offers could not be loaded.'
        setOfferFeed(current => current.status === 'ready' ? current : { items: [], status: 'failed', error })
      })
    }
    refreshOffers()
    window.addEventListener('focus', refreshOffers)
    return () => { request?.abort(); window.removeEventListener('focus', refreshOffers) }
  }, [isAdminRoute, offerPage])
  useEffect(() => saveCart(cart, !hasLiveCatalog.current, !offersLoaded.current), [cart])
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
    if ((products.find(item => item.id === product.id) ?? product).inStock === false) return
    setCart(current => {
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
          product,
          weight,
          quantity: 1,
        },
      ]
    })

    setCartOpen(true)
    setActiveProduct(null)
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
          (change < 0 || line.product.inStock !== false)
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
    return (
      <Suspense fallback={<StoreLoading />}>
        <AdminPage />
      </Suspense>
    )
  }

  // =====================================
  // MAIN WEBSITE
  // =====================================

  return (
    <>
      {showIntro && <TraditionalLoader key={introKey} duration={600} onComplete={() => setIntroKey(null)} />}

      <div
        className={`site-shell page-${page}`}
        id={page === 'home' ? 'home' : 'app'}
      >
        <AnnouncementBar
          messages={announcementMessages}
        />

        <Navbar
          page={page}
          products={products}
          cartCount={cartCount}
          wishlistCount={wishlist.length}
          wishlistOnly={wishlistOnly}
          searchOpen={searchOpen}
          searchQuery={catalogSearch}
          onNavigate={navigate}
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
              : setCartOpen(true)
          }
        />

        <main>
          {savedItemsReview && (
            <aside className="saved-items-review" aria-label="Saved items update">
              <p>Some saved items could not be restored after the catalog update. Please add those items again from the shop.</p>
              <button type="button" className="text-link" onClick={() => {
                acknowledgeSavedItemsReview()
                setSavedItemsReview(false)
              }}>Dismiss</button>
            </aside>
          )}
          <Suspense fallback={<StoreLoading inline />}>
          <RouteScroll />
          {detailProduct ? (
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
            />
          ) : supportRoutes.includes(page) ? (
            <CustomerSupport
              key={page}
              page={page}
            />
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
              products={
                category
                  ? products.filter(
                      item =>
                        (item.categorySlug ?? catalogSlug(item.category)) === catalogSlug(category.name),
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
              collections={collections}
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

        <SiteFooter footerRef={footerRef} onNavigate={navigate} />
        <StoreWelcome page={page} />

        <ContactShortcut footerRef={footerRef} onNavigate={navigate} />

        <ShoppingOverlays
          cartOpen={cartOpen}
          cart={cart}
          cartCount={cartCount}
          cartTotal={cartTotal}
          onClose={() => setCartOpen(false)}
          onUpdateQuantity={updateQuantity}
          onBrowse={() => showCatalog()}
          activeProduct={activeProduct && (products.find(item => item.id === activeProduct.id) ?? activeProduct)}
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
