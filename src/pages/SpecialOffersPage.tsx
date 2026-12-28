import { ArrowLeft, ArrowRight } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import { useState } from 'react'
import { formatOfferPrice, offerCartProduct, type SpecialOffer, type StorefrontOffers } from '../data/specialOfferClient'
import { usePrefersReducedMotion } from '../components/usePrefersReducedMotion'
import { optimizedCloudinaryImage } from '../../shared/cloudinaryMedia'
import { prebookingPhone, prebookingPhoneHref } from '../data/storeContact'
import type { ModulePagesProps } from './ModulePages'
import './SpecialOffersPage.css'

function OfferMedia({ offer }: { offer: SpecialOffer }) {
  const [videoFailed, setVideoFailed] = useState(false)
  const cover = optimizedCloudinaryImage(offer.imageUrl ?? '/brand/homegift.webp', 1200)
  const prefersReducedMotion = usePrefersReducedMotion()

  if (!offer.videoUrl || videoFailed) {
    return <img className="special-offer-media" src={cover} alt={offer.title} decoding="async" />
  }

  return <video className="special-offer-media" src={offer.videoUrl} poster={cover}
    aria-label={`Video for ${offer.title}`} controls autoPlay={!prefersReducedMotion}
    muted loop playsInline preload="none"
    onError={() => setVideoFailed(true)} />
}

export function SpecialOffersPage({ addToCart, offerFeed }: {
  addToCart: ModulePagesProps['onAddToCart']
  offerFeed: StorefrontOffers
}) {
  const [searchParams] = useSearchParams()
  const { items: offers, status, error } = offerFeed

  const offerId = Number(searchParams.get('offer'))
  const selected = Number.isSafeInteger(offerId) && offerId > 0
    ? offers.find(offer => offer.id === offerId)
    : undefined

  function addOffer(offer: SpecialOffer) {
    const product = offerCartProduct(offer)
    if (product) addToCart(product, '250g')
  }

  return (
    <div id="module-content" className="special-offers module-content-wrap">
      {!searchParams.has('offer') && <header className="special-offers-intro">
        <p className="eyebrow">CURRENT SAVINGS</p>
        <h2>Current offers</h2>
        <p>Browse published discounts and sweet combos.</p>
      </header>}

      {status === 'loading' && <p role="status">Loading current offers…</p>}
      {status === 'failed' && <p role="alert">{error}</p>}
      {status === 'ready' && selected && <article className="special-offer-detail">
        <Link className="special-offer-back" to="/special-offers"><ArrowLeft size={17} /> All offers</Link>
        <div className="special-offer-layout">
          {(selected.imageUrl || selected.videoUrl) && <div className="special-offer-gallery">
            <OfferMedia key={selected.id} offer={selected} />
          </div>}
          <div className="special-offer-copy">
            <p className="special-offer-kicker"> {selected.kind === 'combo' ? 'COMBO OFFER' : 'SPECIAL OFFER'}</p>
            <h2>{selected.title}</h2>
            <p>{selected.description}</p>
            <div className="special-offer-pricing">
              <strong>{selected.offerPricePaise === null ? 'Quote on request' : formatOfferPrice(selected.offerPricePaise)}</strong>
              {selected.basePricePaise !== null && selected.discountPaise > 0 && <><del>{formatOfferPrice(selected.basePricePaise)}</del><span>{selected.discountPercent}% off</span></>}
            </div>
            <h3>Offer details</h3>
            {selected.kind === 'special'
              ? <ul className="special-offer-includes">{selected.details.split('\n').filter(Boolean).map(item => <li key={item}>{item}</li>)}</ul>
              : <p className="special-offer-details">{selected.details}</p>}
            <p className="special-offer-note">Please confirm current availability and final details with the shop before booking.</p>
            <div className="special-offer-actions">
            {selected.offerPricePaise !== null && selected.offerPricePaise > 0 &&
              <button className="special-offer-button" type="button" onClick={() => addOffer(selected)}>Add to cart</button>}
            <a className="special-offer-link" href={prebookingPhoneHref}>Call to enquire · {prebookingPhone}</a>
            </div>
          </div>
        </div>
      </article>}
      {status === 'ready' && searchParams.has('offer') && !selected && <p role="alert">This offer is no longer available.</p>}
      {status === 'ready' && !searchParams.has('offer') && <>
        <section className="special-offers-grid" aria-label="Current offers">
          {offers.map(offer => <article className="special-offer-card" key={offer.id}>
            {offer.imageUrl && <Link className="special-offer-photo" to={`/special-offers?offer=${offer.id}`} aria-label={`View ${offer.title}`}>
              <img src={optimizedCloudinaryImage(offer.imageUrl, 840)} alt="" width={840} height={840} loading="lazy" decoding="async" />
            </Link>}
            <div className="special-offer-card-copy">
              <p className="special-offer-kicker">{offer.kind === 'combo' ? 'COMBO OFFER' : 'SPECIAL OFFER'}{offer.discountPercent > 0 && ` · ${offer.discountPercent}% OFF`}</p>
              <h3>{offer.title}</h3>
              <p>{offer.description}</p>
              <div className="special-offer-pricing">
                <strong>{offer.offerPricePaise === null ? 'Quote on request' : formatOfferPrice(offer.offerPricePaise)}</strong>
                {offer.basePricePaise !== null && offer.discountPaise > 0 && <><del>{formatOfferPrice(offer.basePricePaise)}</del><span>{offer.discountPercent}% off</span></>}
              </div>
              <div className="special-offer-actions">
              {offer.offerPricePaise !== null && offer.offerPricePaise > 0 &&
                <button className="special-offer-button" type="button" onClick={() => addOffer(offer)}>Add to cart</button>}
              <Link className="special-offer-link" to={`/special-offers?offer=${offer.id}`}>
                View details <ArrowRight size={16} aria-hidden="true" />
              </Link>
              </div>
            </div>
          </article>)}
        </section>
        {!offers.length && <p className="special-offers-empty">No offers are available right now.</p>}
      </>}
    </div>
  )
}
