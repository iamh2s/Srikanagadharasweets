import { ArrowDown } from 'lucide-react'
import { heroImageSources } from '../../shared/cloudinaryMedia'
import './CinematicHero.css'

/* =========================================
   PAGE IMAGES
========================================= */

const pageImages: Record<string, string> = {
  'shop-all': '/brand/indian-sweets-hero.webp',
  sweets: '/brand/indian-sweets-hero.webp',
  savouries: '/brand/homecelebration2.webp',
  'gift-boxes': '/brand/giftbox.webp',
  'special-offers': '/brand/homegift.webp',
  'our-story': '/brand/homecelebration1.webp',
}

/* =========================================
   PAGE CONTENT
========================================= */

type PageCopy = {
  kicker: string
  title: string
  accent: string
  summary: string
}

const pageCopy: Record<string, PageCopy> = {
  'shop-all': {
    kicker: 'THE KANAGADHARA COLLECTION',
    title: 'A little joy,',
    accent: 'for every table.',
    summary:
      'Explore the flavours that turn everyday moments into something worth remembering.',
  },

  sweets: {
    kicker: 'HANDCRAFTED WITH TRADITION',
    title: 'Golden days,',
    accent: 'sweeter ways.',
    summary:
      'From ghee-rich classics to delicate milk sweets, every piece carries a taste of home.',
  },

  savouries: {
    kicker: 'CRUNCH INTO SOMETHING GOOD',
    title: 'A little spice,',
    accent: 'a lot of joy.',
    summary:
      'Small-batch savouries made for chai breaks, long conversations, and one-more-handful moments.',
  },

  'gift-boxes': {
    kicker: 'GIVE A LITTLE HAPPINESS',
    title: 'Thoughtful gifts,',
    accent: 'beautifully shared.',
    summary:
      'A celebration-ready collection, wrapped with care and filled with everyone’s favourites.',
  },

  'special-offers': {
    kicker: 'COMBO & SPECIAL OFFERS',
    title: 'Good things,',
    accent: 'better shared.',
    summary:
      'Explore our signature sweets offer and ask us to help plan a selection for your next gathering.',
  },

  'our-story': {
    kicker: 'ROOTED IN THE WAY WE SHARE',
    title: 'Made with care.',
    accent: 'Kept by tradition.',
    summary:
      'Some recipes feel like coming home. We make every sweet to bring that feeling to your table.',
  },
}

/* =========================================
   HERO COMPONENT
========================================= */

type CinematicHeroProps = {
  page: string
}

export function CinematicHero({
  page,
}: CinematicHeroProps) {
  const copy = pageCopy[page] ?? pageCopy['shop-all']

  const src =
    pageImages[page] ?? pageImages['shop-all']

  return (
    <section
      key={page}
      className={`module-hero module-hero-${page}`}
      aria-labelledby="module-hero-title"
    >
      {/* Background image */}

      <img
        className="module-hero-image"
        {...heroImageSources(src)}
        alt=""
        loading="eager"
        {...{ fetchpriority: "high" }}
        decoding="async"
      />

      {/* Background gradient */}

      <div
        className="module-hero-shade"
        aria-hidden="true"
      />

      {/* Decorative texture */}

      <div
        className="module-hero-grain"
        aria-hidden="true"
      />

      {/* Decorative corners */}

      <span
        className="hero-corner hero-corner-top-left"
        aria-hidden="true"
      />

      <span
        className="hero-corner hero-corner-top-right"
        aria-hidden="true"
      />

      <span
        className="hero-corner hero-corner-bottom-left"
        aria-hidden="true"
      />

      <span
        className="hero-corner hero-corner-bottom-right"
        aria-hidden="true"
      />

      {/* Main content */}

      <div className="module-hero-content">

        <p className="module-kicker">
          <span aria-hidden="true" />

          {copy.kicker}

          <span aria-hidden="true" />
        </p>

        <h1 id="module-hero-title">
          <span className="module-title-main">
            {copy.title}
          </span>

          <em className="module-title-accent">
            {copy.accent}
          </em>
        </h1>

        <p className="module-hero-summary">
          {copy.summary}
        </p>

        {/* Discover button */}

        <a
          className="module-scroll-link"
          href="#module-content"
        >
          <span className="module-button-text">
            DISCOVER MORE
          </span>

          <span className="module-button-icon">
            <ArrowDown size={17} strokeWidth={1.8} />
          </span>
        </a>

      </div>

      {/* Bottom right brand signature */}

      <div
        className="module-hero-index"
        aria-hidden="true"
      >
        <span>SRI</span>

        <strong>KANAGADHARA</strong>

        <i />
      </div>

      {/* Bottom left caption */}

      <span className="module-hero-caption">
        SRI KANAGADHARA SWEETS

        <i aria-hidden="true" />

        MADE TO BE SHARED
      </span>

    </section>
  )
}
