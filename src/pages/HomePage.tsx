import { StockLeft } from '../components/StockLeft'
import { categoryShopPath, isSoldOut, productSlug, soldOutLabel, type CatalogCategory } from '../data/catalogClient'
import { formatOfferPrice, type StorefrontOffers } from '../data/specialOfferClient'
import { usePrefersReducedMotion } from '../components/usePrefersReducedMotion'
import './HomePage.css'
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {
  ArrowRight,
  ChevronDown,
  Flower2,
  Gift,
  Heart,
  Leaf,
  MessageCircle,
  PackageCheck,
  Plus,
  Sparkles,
  ShoppingBag,
  X,
} from 'lucide-react'
import Component from '@/components/ui/landing-page'
import CardCarousel from '@/components/ui/card-carousel'
import { formatPrice } from '../data/storefront'
import type { Product, Weight } from './ModulePages'
import { optimizedCloudinaryImage } from '../../shared/cloudinaryMedia'
import PolaroidLineCarousel from "@/components/ui/PolaroidLineCarousel";

type CartAdd = (product: Product, weight: Weight) => void

type HomePageProps = {
  categories: CatalogCategory[]
  offerFeed: StorefrontOffers
  products: Product[]
  wishlist: number[]
  toggleWishlist: (productId: number) => void
  weights: Record<number, Weight>
  setWeights: Dispatch<SetStateAction<Record<number, Weight>>>
  setActiveProduct: Dispatch<SetStateAction<Product | null>>
  addToCart: CartAdd
  navigate: (path: string) => void
}

const productVideos: Record<string, string | undefined> = {
  'mysore-pak': '/Video/mysore-pak.mp4',
  laddu: '/Video/laddo.mp4',
  'kaju-katli': '/Video/kajukatli.mp4',
  baatusha: '/Video/badusha.mp4',
  badusha: '/Video/badusha.mp4',
}
const bestSellerOrder = ['mysore pak', 'laddu', 'kaju katli', 'badusha']

// A fresh visit to the home page draws the menu and the big picture first: one first draw with every section held the
// whole page back on a slow phone. A #link, reload and Back need the whole page at once, to scroll to the right place.
export const drawsTopFirst = (pathname: string, hash: string, type: string | undefined) => pathname === '/' && !hash && type === 'navigate'
let firstVisit = typeof window !== 'undefined' && drawsTopFirst(window.location?.pathname ?? '', window.location?.hash ?? '',
  (performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined)?.type)

export function HomePage({
  categories,
  offerFeed,
  products,
  wishlist,
  toggleWishlist,
  weights,
  setWeights,
  setActiveProduct,
  addToCart,
  navigate,
}: HomePageProps) {
  const [videoQuickViewId, setVideoQuickViewId] = useState<number | null>(null)
  const videoQuickView = products.find(product => product.id === videoQuickViewId)
  const [modalWeight, setModalWeight] = useState<Weight>('250g')
  const [failedVideos, setFailedVideos] = useState<string[]>([])
  const { items: specialOffers, status: offerStatus } = offerFeed
  const cardVideoRefs = useRef<Record<number, HTMLVideoElement | null>>({})
  // Keep animation frames and playback control outside React state to avoid rerenders.
  const tiltFrames = useRef(new Map<HTMLElement, number>())
  const visibleVideoIds = useRef(new Set<number>())
  const prefersReducedMotion = usePrefersReducedMotion()
  const [whole, setWhole] = useState(!firstVisit)
  useEffect(() => {
    firstVisit = false
    if (whole) return
    // The frame callback runs before the first paint, its timeout after it.
    let timer = 0
    const frame = requestAnimationFrame(() => { timer = window.setTimeout(() => setWhole(true)) })
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer) }
  }, [whole])

  // What had focus when the quick view opened. Adding to the bag no longer opens the bag drawer, which used to take
  // focus, so the add button going away would drop focus to the top of the page.
  const quickViewOpener = useRef<HTMLElement | null>(null)
  const openProduct = (product: Product) => {
    if (visibleBestSellers.some((item) => item.id === product.id)) {
      quickViewOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setModalWeight(weights[product.id] ?? '250g')
      setVideoQuickViewId(product.id)
    } else {
      setActiveProduct(product)
    }
  }

  const bestSellerProducts = bestSellerOrder
    .map((name) => products.find((product) => product.name.toLowerCase().includes(name)))
    .filter((product): product is Product => Boolean(product))
  const visibleBestSellers = (products.some(product => product.bestSeller !== undefined)
    ? products.filter(product => product.bestSeller)
    : [
    ...bestSellerProducts,
    ...products.filter((product) => !bestSellerProducts.some((item) => item.id === product.id)),
  ].slice(0, 4))
  const sellerIds = visibleBestSellers.map((product) => product.id).join(',')

  // Only decode videos while their cards are on screen and the page is active.
  // The observer itself updates videos; no React setState during scrolling.
  useEffect(() => {
    const videos = Object.values(cardVideoRefs.current).filter(
      (video): video is HTMLVideoElement => Boolean(video)
    )
    const playVisible = (video: HTMLVideoElement) => {
      const id = Number(video.dataset.productId)
      const allowed = visibleVideoIds.current.has(id) && !videoQuickView &&
        !document.hidden && !prefersReducedMotion
      if (!allowed) {
        video.pause()
      } else if (video.paused) {
        void video.play().catch(() => {})
      }
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const video = entry.target as HTMLVideoElement
        const id = Number(video.dataset.productId)
        if (entry.isIntersecting) visibleVideoIds.current.add(id)
        else visibleVideoIds.current.delete(id)
        playVisible(video)
      }
    }, { threshold: 0.15, rootMargin: '80px 0px' })
    for (const video of videos) observer.observe(video)
    const updatePlayback = () => videos.forEach(playVisible)
    document.addEventListener('visibilitychange', updatePlayback)
    updatePlayback()
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', updatePlayback)
      videos.forEach((video) => video.pause())
    }
  }, [sellerIds, videoQuickView, prefersReducedMotion, whole])

  useEffect(() => {
    return () => {
      for (const frame of tiltFrames.current.values()) cancelAnimationFrame(frame)
      tiltFrames.current.clear()
    }
  }, [])

  useEffect(() => {
    if (!videoQuickView) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setVideoQuickViewId(null)
    }
    window.addEventListener('keydown', onEscape)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onEscape)
      document.body.style.overflow = previousOverflow
    }
  }, [videoQuickView])

  // Same 3D effect and glare, now capped to one DOM write per animation frame.
  const onTilt = (event: React.MouseEvent<HTMLElement>) => {
    if (prefersReducedMotion) return
    const el = event.currentTarget
    const rect = el.getBoundingClientRect()
    const x = (event.clientX - rect.left) / rect.width
    const y = (event.clientY - rect.top) / rect.height
    const oldFrame = tiltFrames.current.get(el)
    if (oldFrame !== undefined) cancelAnimationFrame(oldFrame)
    tiltFrames.current.set(el, requestAnimationFrame(() => {
      el.style.setProperty('--ry', `${(x - 0.5) * 12}deg`)
      el.style.setProperty('--rx', `${(0.5 - y) * 12}deg`)
      el.style.setProperty('--mx', `${x * 100}%`)
      el.style.setProperty('--my', `${y * 100}%`)
      tiltFrames.current.delete(el)
    }))
  }

  const resetTilt = (event: React.MouseEvent<HTMLElement>) => {
    const el = event.currentTarget
    const oldFrame = tiltFrames.current.get(el)
    if (oldFrame !== undefined) cancelAnimationFrame(oldFrame)
    tiltFrames.current.delete(el)
    el.style.setProperty('--rx', '0deg')
    el.style.setProperty('--ry', '0deg')
    el.style.setProperty('--mx', '50%')
    el.style.setProperty('--my', '50%')
  }

  return (
    <>
      <Component />

        {whole ? <>

        <section className="promise-strip" aria-label="Our promise" data-aos="fade-up">
          <div><Leaf size={40} /><span style={{fontSize:12}}>Freshly Made Daily</span></div>
          <span className="promise-separator">✦</span>
          <div><Sparkles size={40} /><span style={{fontSize:12}}>Premium Ingredients</span></div>
          <span className="promise-separator">✦</span>
          <div><PackageCheck size={40} /><span style={{fontSize:12}}>Traditional Recipes</span></div>
          <span className="promise-separator">✦</span>
          <div><Gift size={40} /><span style={{fontSize:12}}  >Elegant Gift Packaging</span></div>
        </section>

        {/* UPDATED SHOP BY CATEGORY JSX */}

<section
  className="section category-section"
  id="categories"
>
  <div
    className="category-heading"
    data-aos="fade-up"
  >
    <span
      className="category-heading-ornament"
      aria-hidden="true"
    >
      ✧
    </span>

    <h2>Shop by Category</h2>
  </div>

  <div data-aos="fade-up" data-aos-delay="80" style={{ maxWidth: '780px', margin: '0 auto' }}>
    <CardCarousel
      images={categories.map(
        category => ({
          src: category.image,
          title: category.name,
          route: categoryShopPath(category),
        })
      )}
      onSelect={navigate}
    />
  </div>
</section>


<section className="craft-section" id="gift-offer" aria-labelledby="offers-heading">
  <div className="craft-heading">
    <h2 id="offers-heading">Sweet discounts &amp; combo offers</h2>
    {offerStatus === 'loading' && <p role="status">Loading offers…</p>}
    {offerStatus === 'failed' && <p role="alert">Offers are temporarily unavailable.</p>}
    {offerStatus === 'ready' && !specialOffers.length && <p>No offers are available right now.</p>}
  </div>
  {specialOffers.length > 0 && <div className="craft-polaroid">
    <PolaroidLineCarousel
      slides={specialOffers.map(offer => ({
        image: optimizedCloudinaryImage(offer.imageUrl ?? '/brand/homegift.webp', 720),
        title: offer.title,
        caption: offer.kind === 'combo' ? 'Combo offer' : 'Special offer',
        price: offer.offerPricePaise === null ? 'Quote on request' : formatOfferPrice(offer.offerPricePaise),
        originalPrice: offer.basePricePaise !== null && offer.discountPaise > 0 ? formatOfferPrice(offer.basePricePaise) : undefined,
        link: `special-offers?offer=${offer.id}`,
      }))}
      height="clamp(465px, 55vw, 650px)"
      cardWidth={270}
      sag={30}
      swing={0.5}
      autoplay={1500}
      string="#b99555"
      ink="#17302e"
      ariaLabel="Sweet discounts and combo offers"
      onActivate={slide => { if (slide.link) navigate(slide.link) }}
    />
  </div>}
</section>

{/* best sellers */}

<section className="section bestsellers-section" id="bestsellers">
  <div className="bestsellers-inner">
    <div className="bestsellers-heading" data-aos="fade-up">
      <div className="bestsellers-eyebrow">
        <span className="ornament-line" />
        <span className="ornament-flower">✥</span>
        Our Selection
        <span className="ornament-flower">✥</span>
        <span className="ornament-line" />
      </div>

      <div className="bestsellers-title-row">
        <h2>
          Best <em>Sellers.</em>
        </h2>
        <a
          className="bestsellers-view-all"
          href="/shop-all"
          onClick={(event) => {
            event.preventDefault()
            navigate("shop-all")
          }}
        >
          View all products <ArrowRight size={17} />
        </a>
      </div>

      <p className="bestsellers-note">
        A curated selection of our most popular sweets, loved by our customers for their authentic taste and premium quality.
      </p>
    </div>

    <div
      className="premium-product-grid fx-tilt fx-shine fx-focus"
    >
      {visibleBestSellers.map((product, index) => {
        const weight = weights[product.id] ?? "250g"
        const isWishlisted = wishlist.includes(product.id)
        const videoSrc = product.videoUrl ?? productVideos[productSlug(product)]
        const previewImage = optimizedCloudinaryImage(product.image, 720)

        return (
          <article
            className="premium-product-card"
            key={product.id}
            onClick={() => openProduct(product)}
            onMouseMove={onTilt}
            onMouseLeave={resetTilt}
          >
            <div className="premium-card-border">
              <span className="royal-card-crown" aria-hidden="true">✦</span>
              <div className="premium-card-content">
                <div className="premium-image-wrap">
                  <button
                    className="premium-product-image"
                    onClick={(event) => { event.stopPropagation(); openProduct(product) }}
                    aria-label={`View ${product.name} details`}
                  >
                    {!videoSrc || failedVideos.includes(videoSrc) || prefersReducedMotion ? (
                      <img src={previewImage} alt={product.name} loading="lazy" decoding="async" />
                    ) : (
                      <video
                        ref={(node) => { cardVideoRefs.current[product.id] = node }}
                        data-product-id={product.id}
                        src={videoSrc}
                        poster={previewImage}
                        aria-label={`${product.name} product video`}
                        muted
                        loop
                        playsInline
                        preload="none"
                        disablePictureInPicture
                        onError={() => setFailedVideos((current) => current.includes(videoSrc) ? current : [...current, videoSrc])}
                        style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', aspectRatio: '4 / 3' }}
                      />
                    )}
                  </button>

                  <span className={`premium-product-badge premium-badge-${index % 4}`}>
                    Bestseller
                  </span>

                  <button
                    className={`premium-wishlist ${isWishlisted ? "is-active" : ""}`}
                    onClick={(event) => { event.stopPropagation(); toggleWishlist(product.id) }}
                    aria-label={
                      isWishlisted
                        ? `Remove ${product.name} from wishlist`
                        : `Add ${product.name} to wishlist`
                    }
                    aria-pressed={isWishlisted}
                  >
                    <Heart size={19} fill={isWishlisted ? "currentColor" : "none"} />
                  </button>

                  <button
                    className="premium-quick-view"
                    onClick={(event) => { event.stopPropagation(); openProduct(product) }}
                  >
                    Quick view <ArrowRight size={14} />
                  </button>
                </div>

                <div className="premium-product-info">
                  <div className="premium-category">
                    <span />
                    {product.category}
                    <span />
                  </div>

                  <a
                    href={`/products/${productSlug(product)}`}
                    className="premium-product-name"
                    onClick={event => {
                      event.stopPropagation()
                      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
                      event.preventDefault()
                      openProduct(product)
                    }}
                  >
                    {product.name}
                  </a>

                  <p className="premium-description">{product.description}</p>

                  <div className="premium-purchase">
                    <label className="premium-weight">
                      <span className="sr-only">Choose weight for {product.name}</span>
                      <select
                        value={weight}
                        onClick={(event) => event.stopPropagation()}
                        onChange={(event) =>
                          setWeights((current) => ({
                            ...current,
                            [product.id]: event.target.value as Weight,
                          }))
                        }
                      >
                        {(["250g", "500g", "1kg"] as const).map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                      <ChevronDown size={15} />
                    </label>

                    <span className="premium-price-divider" />

                    <strong className="premium-price">
                      {formatPrice(product.prices[weight])}
                    </strong>
                  </div>

                  <StockLeft product={product} />
                  <button
                    className="premium-add-button"
                    disabled={isSoldOut(product, weight)}
                    onClick={(event) => { event.stopPropagation(); addToCart(product, weight) }}
                  >
                    <span className="premium-bag-icon">
                      <ShoppingBag size={17} />
                    </span>
                    {isSoldOut(product, weight) ? soldOutLabel(product, weight) : 'Add to bag'}
                    <Plus size={17} />
                  </button>

                  <div className="premium-bottom-ornament">
                    <span>❁</span>
                  </div>
                </div>
              </div>
            </div>
          </article>
        )
      })}
    </div>
  </div>
</section>

        <section className="section reasons-section">
          <div className="center-heading" data-aos="fade-up">
            <p className="eyebrow"><span /> The Kanagadhara way <span /></p>
            <h2>Good things, <em>from the heart.</em></h2>
            <p><a href="/tamil-nadu-sweets-delivery" className="text-link" onClick={event => { event.preventDefault(); navigate('tamil-nadu-sweets-delivery') }}>Sweets delivered all over Tamil Nadu and India <ArrowRight size={15} /></a></p>
          </div>
          <div className="reasons-grid">
            <article className="reason-card" data-aos="fade-up">
              <span className="reason-icon"><Flower2 size={23} /></span>
              <h3>Freshly made daily</h3>
              <p>Prepared fresh with care for the moments you want to share.</p>
            </article>
            <article className="reason-card" data-aos="fade-up" data-aos-delay="80">
              <span className="reason-icon"><Leaf size={23} /></span>
              <h3>Premium ingredients</h3>
              <p>Ingredients selected carefully for flavour and quality.</p>
            </article>
            <article className="reason-card" data-aos="fade-up" data-aos-delay="160">
              <span className="reason-icon"><Sparkles size={23} /></span>
              <h3>Traditional recipes</h3>
              <p>Familiar recipes that bring the taste of tradition to your table.</p>
            </article>
            <article className="reason-card" data-aos="fade-up" data-aos-delay="240">
              <span className="reason-icon"><Heart size={23} /></span>
              <h3>Elegant gift packaging</h3>
              <p>Thoughtful presentation for gifts and celebrations.</p>
            </article>
          </div>
        </section>

      <section
  className="section collection-section ks-celebration"
  id="collections"
>
  <div className="section-heading" data-aos="fade-up">
    <div>
      <p className="eyebrow">
        <span /> A box for every kind of joy
      </p>

      <h2>
        Celebrate every <em>occasion.</em>
      </h2>
    </div>
  </div>

  <div className="collection-grid collection-grid--single">
      <a
        className="collection-card"
        data-aos="fade-up"
        href="/bulk-enquiry"
        onClick={(event) => {
          event.preventDefault();

          navigate('bulk-enquiry');
        }}
      >

        <img
          src={optimizedCloudinaryImage('/brand/homecelebration2.webp', 960)}
          alt=""
          loading="lazy"
          decoding="async"
          className="celebration-image"
        />

        <span className="collection-shade" />

        <span
          className="celebration-border"
          aria-hidden="true"
        />

        <span
          className="celebration-ornament"
          aria-hidden="true"
        >
          ✦
        </span>

        <span className="collection-copy">
          <span className="collection-kicker">
            <span className="celebration-line" />
            A little joy, just because
            <span className="celebration-line" />
          </span>

          <strong>Bulk booking</strong>

          <span className="celebration-description">
            Planning a celebration? Book your sweets in bulk.
          </span>

          <span className="collection-link">
            Book bulk order
            <ArrowRight size={15} />
          </span>
        </span>

        <span
          className="collection-corner"
          aria-hidden="true"
        >
          <ArrowRight size={18} />
        </span>
      </a>
  </div>
</section>

        <section className="community-section" data-aos="fade-up">
          <div className="community-mark"><MessageCircle size={21} /></div>
          <p className="eyebrow"><span /> From our table to yours</p>
          <h2>Some things are just <em>better shared.</em></h2>
          <p>Tag your sweet moments with <strong>#KanagadharaSweets</strong> and let us be a little part of your celebrations.</p>
          <a href="/contact" onClick={(event) => { event.preventDefault(); navigate('contact') }} className="text-link">Get in touch <ArrowRight size={15} /></a>
        </section>

        </> : <div aria-hidden="true" style={{ minHeight: '100vh' }} />}

        {videoQuickView && (() => {
          const src = videoQuickView.videoUrl ?? productVideos[productSlug(videoQuickView)]
          const fallbackImage = videoQuickView.image
          return (
            <div className="ks-video-modal-backdrop" onMouseDown={(event) => {
              if (event.target === event.currentTarget) setVideoQuickViewId(null)
            }}>
              <section className="ks-video-modal ks-cinematic-preview" role="dialog" aria-modal="true" aria-label={`${videoQuickView.name} quick view`}>
                <button className="ks-video-modal-close" aria-label="Close quick view" onClick={() => setVideoQuickViewId(null)}><X size={22} /></button>
                <div className="ks-video-modal-media">
                  {!src || prefersReducedMotion || failedVideos.includes(src) ? (
                    <img src={fallbackImage} alt={videoQuickView.name} />
                  ) : (
                    <video
                      key={src}
                      src={src}
                      poster={fallbackImage}
                      autoPlay muted loop playsInline preload="metadata"
                      disablePictureInPicture
                      onError={() => setFailedVideos((current) => current.includes(src) ? current : [...current, src])}
                    />
                  )}
                </div>
                <div className="ks-video-modal-content">
                  <p className="ks-video-modal-category">{videoQuickView.category}</p>
                  <h2>{videoQuickView.name}</h2>
                  <p>{videoQuickView.description}</p>
                  <div className="ks-video-modal-sizes" aria-label="Choose weight">
                    {(['250g', '500g', '1kg'] as const).map((weight) => (
                      <button key={weight} type="button" aria-pressed={modalWeight === weight} className={modalWeight === weight ? 'active' : ''} onClick={() => setModalWeight(weight)}>{weight}</button>
                    ))}
                  </div>
                  <strong className="ks-video-modal-price">{formatPrice(videoQuickView.prices[modalWeight])}</strong>
                  <button className="ks-video-modal-add" disabled={isSoldOut(videoQuickView, modalWeight)}
                    onClick={() => {
                      addToCart(videoQuickView, modalWeight)
                      setVideoQuickViewId(null)
                      const back = quickViewOpener.current
                      requestAnimationFrame(() => { if (back?.isConnected) back.focus() })
                    }}>
                    <ShoppingBag size={18} /> {isSoldOut(videoQuickView, modalWeight) ? soldOutLabel(videoQuickView, modalWeight) : 'Add to bag'}
                  </button>
                </div>
              </section>
            </div>
          )
        })()}
    </>
  )
}
