import { Link } from 'react-router-dom'
import { ArrowRight } from 'lucide-react'
import { optimizedCloudinaryImage } from '../../shared/cloudinaryMedia'
import { sweetsStory } from '../../shared/storyPage'
import { aboutPhotos } from './about/photos'
import { KitchenStory } from './about/kitchen/KitchenStory'
import './AboutPage.css'

const { story } = aboutPhotos
const steps = [
  { title: 'Honest ingredients', photo: story.ingredients,
    text: ['We start with ingredients chosen for flavour, freshness, and the care they deserve.'] },
  { title: 'Time-honoured craft', photo: story.craft,
    text: ['Good things take patience. We hold close to the methods that make every bite familiar.'] },
  { title: 'Inside the sweet box', photo: story.box,
    text: ['Open a mixed box and each sweet has its own texture. Motichoor Laddu pulls apart into tiny pearls. Kaju Katli has a smooth cashew bite, while Badusha breaks into delicate layers.'] },
  { title: 'Made for sharing', photo: story.sharing,
    text: ['Every box is prepared with one simple thought: who will you share it with?'] },
]

type Photo = (typeof aboutPhotos)['giving']

// A see-through cut-out at its own ratio; it slides in from its side (AOS turns itself off under reduced motion).
function Cutout({ photo, side }: { photo: Photo; side: 'left' | 'right' }) {
  return <img className={'ks-about-cutout ks-about-cutout--' + side} src={optimizedCloudinaryImage(photo.path, 720)}
    srcSet={[480, 720, 960, 1280].map(width => `${optimizedCloudinaryImage(photo.path, width)} ${width}w`).join(', ')}
    sizes="(min-width: 900px) 40vw, 90vw" alt={photo.alt} width={photo.width} height={photo.height} loading="lazy" decoding="async"
    data-aos={side === 'right' ? 'fade-left' : 'fade-right'} />
}

// The third plate of each group shows only from 960 px; lazy, so phones never fetch it.
function Plate({ path, lazy }: { path: string; lazy: boolean }) {
  return <img className="ks-about-plate" src={optimizedCloudinaryImage(path, 480)} alt="" width={240} height={240}
    loading={lazy ? 'lazy' : undefined} decoding="async" />
}

// Two soft gold swirls behind the hero, after the 21st.dev "Floating Food Hero" layout.
function Swirls() {
  return <>
    <svg className="ks-about-swirl ks-about-swirl--start" viewBox="0 0 600 600" fill="none" aria-hidden="true">
      <path d="M515.266 181.33C377.943 51.564 128.537 136.256 50.8123 293.565C-26.9127 450.874 125.728 600 125.728 600" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
    <svg className="ks-about-swirl ks-about-swirl--end" viewBox="0 0 700 700" fill="none" aria-hidden="true">
      <path d="M26.8838 528.274C193.934 689.816 480.051 637.218 594.397 451.983C708.742 266.748 543.953 2.22235 543.953 2.22235" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  </>
}

// The shop's own story: floating plates around the note, the story beside see-through photos, gifting, and a way onward.
export function AboutPage() {
  const plates = aboutPhotos.plates
  return (
    <article className="ks-about" id="module-content">
      <KitchenStory />

      <section className="ks-about-india" aria-labelledby="about-sweets-title">
        <div className="ks-about-inner">
          <h2 id="about-sweets-title">{sweetsStory.heading}</h2>
          <p>{sweetsStory.text}</p>
        </div>
      </section>

      <header className="ks-about-hero">
        <Swirls />
        <div className="ks-about-inner ks-about-hero-grid">
          <div className="ks-about-plates ks-about-plates--start" aria-hidden="true">
            {plates.slice(0, 3).map((path, index) => <Plate key={path} path={path} lazy={index === 2} />)}
          </div>
          <div className="ks-about-hero-copy">
            <p className="ks-about-kicker">A note from our family</p>
            <h2>Some recipes carry <em>memories.</em></h2>
            <p>At Kanagadhara, sweetness has never been just about taste. It is the first box opened at a family gathering,
              the treat you take along to friends, and the last piece someone saves for you.</p>
            <p className="ks-about-signature">Made with warmth, <b>Kanagadhara</b></p>
          </div>
          <div className="ks-about-plates ks-about-plates--end" aria-hidden="true">
            {plates.slice(3).map((path, index) => <Plate key={path} path={path} lazy={index === 2} />)}
          </div>
        </div>
      </header>

      <section className="ks-about-inner ks-about-story" aria-labelledby="about-story-title">
        <header className="ks-about-story-head">
          <p className="ks-about-kicker">The Kanagadhara way</p>
          <h2 id="about-story-title">Rooted in <em>tradition.</em></h2>
        </header>
        <ol className="ks-about-steps">
          {steps.map(({ title, text, photo }, index) => (
            <li key={title} className="ks-about-row">
              <div>
                <h3>{title}</h3>
                {text.map(copy => <p key={copy}>{copy}</p>)}
              </div>
              <Cutout photo={photo} side={index % 2 ? 'left' : 'right'} />
            </li>
          ))}
        </ol>
      </section>

      <section className="ks-about-giving" aria-labelledby="about-giving-title">
        <div className="ks-about-inner ks-about-row">
          <div>
            <p className="ks-about-kicker">The joy of giving</p>
            <h2 id="about-giving-title">A box to <em>take along.</em></h2>
            <p>When you go to someone’s home, start with the sweet they always reach for. For a festival table, choose a mix
              of flavours so everyone can find a favourite.</p>
            <p>Planning gifts for a wedding or an office gathering? Share your guest count, occasion and date with the shop
              so you can discuss a selection that suits the day.</p>
            <Link className="button button-outline" to="/bulk-enquiry">Plan a gift order <ArrowRight size={17} aria-hidden="true" /></Link>
          </div>
          <Cutout photo={aboutPhotos.giving} side="right" />
        </div>
      </section>

      <section className="ks-about-india" aria-labelledby="about-india-title">
        <div className="ks-about-inner">
          <p className="ks-about-kicker">From Ambur to your door</p>
          <h2 id="about-india-title">We send our sweets <em>all over India.</em></h2>
          <p>From Ambur, we send sweets by courier to every district of Tamil Nadu and all over India.
            Wherever your family is, a box of our sweets can reach them.</p>
          <Link className="button button-outline" to="/tamil-nadu-sweets-delivery">How delivery works <ArrowRight size={17} aria-hidden="true" /></Link>
        </div>
      </section>

      <section className="ks-about-close" aria-labelledby="about-close-title">
        <div className="ks-about-inner">
          <p className="ks-about-kicker">Our promise</p>
          <h2 id="about-close-title">Tradition served <em>with every bite.</em></h2>
          <div className="ks-about-actions">
            <Link className="button button-primary" to="/shop-all">Shop sweets <ArrowRight size={17} aria-hidden="true" /></Link>
            <Link className="button button-light" to="/contact">Contact us</Link>
          </div>
        </div>
      </section>
    </article>
  )
}
