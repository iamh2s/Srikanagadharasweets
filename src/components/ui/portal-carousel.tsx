import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { Pause, Play } from 'lucide-react'
import { heroImageSources } from '../../../shared/cloudinaryMedia'
import { usePrefersReducedMotion } from '../usePrefersReducedMotion'
import './portal-carousel.css'

export type PortalCarouselImage = {
  src: string
  alt?: string
  title?: string
}

type PortalCarouselProps = {
  images: PortalCarouselImage[]
  children?: ReactNode
  /** How long each slide is shown. The zoom runs for the same length. */
  slideDuration?: number
  /**
   * When true, the zoom and fades are turned off if the OS "Reduce motion"
   * setting is on. Pass false to show the zoom regardless of that setting.
   */
  respectReducedMotion?: boolean
}

const FADE_MS = 700

const wrapIndex = (index: number, count: number) => ((index % count) + count) % count

/**
 * The slideshow moves on by itself only while it is on screen and not paused. Until the visitor presses
 * pause or play (pausedChoice null), reduced motion counts as paused (WCAG 2.2.2, 2.3.3).
 */
export const autoplays = (count: number, visible: boolean, pausedChoice: boolean | null, reducedMotion: boolean) =>
  count > 1 && visible && !(pausedChoice ?? reducedMotion)

export default function PortalCarousel({
  images,
  children,
  slideDuration = 10000,
  respectReducedMotion = true,
}: PortalCarouselProps) {
  const count = images.length
  const prefersReducedMotion = usePrefersReducedMotion()
  const motionOff = respectReducedMotion && prefersReducedMotion

  const [active, setActive] = useState(0)
  const [previous, setPrevious] = useState<number | null>(null)
  const [visible, setVisible] = useState(false)
  // null until the visitor presses pause or play; reduced motion starts the slideshow paused.
  const [pausedChoice, setPausedChoice] = useState<boolean | null>(null)
  const paused = pausedChoice ?? motionOff
  const carouselRef = useRef<HTMLElement>(null)

  const current = count ? wrapIndex(active, count) : 0

  useEffect(() => {
    const carousel = carouselRef.current
    if (!carousel) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(carousel)
    return () => observer.disconnect()
  }, [count])

  // Auto-advance. The effect restarts whenever the current slide changes,
  // so every slide gets the full duration, including after a manual click.
  useEffect(() => {
    if (!autoplays(count, visible, pausedChoice, motionOff)) return
    const timer = window.setTimeout(() => {
      setPrevious(current)
      setActive(wrapIndex(current + 1, count))
    }, slideDuration)
    return () => window.clearTimeout(timer)
  }, [current, count, slideDuration, visible, pausedChoice, motionOff])

  // Keep the outgoing slide mounted (still zooming) until its fade finishes.
  useEffect(() => {
    if (previous === null) return
    const timer = window.setTimeout(() => setPrevious(null), FADE_MS)
    return () => window.clearTimeout(timer)
  }, [previous])

  const goNext = () => {
    if (count < 2) return
    setPrevious(current)
    setActive(wrapIndex(current + 1, count))
  }

  const onRootClick = (event: MouseEvent<HTMLElement>) => {
    if (
      event.target instanceof Element &&
      event.target.closest('a, button, input, select, textarea, [role="button"]')
    ) {
      return
    }
    goNext()
  }

  if (!count) return null

  const currentImage = images[current]
  const sectionClass = ['portal-carousel', motionOff && 'portal-carousel--static', paused && 'portal-carousel--paused']
    .filter(Boolean)
    .join(' ')

  return (
    <section
      ref={carouselRef}
      onClick={onRootClick}
      aria-label="Explore our handcrafted sweets"
      aria-roledescription="carousel"
      className={sectionClass}
      style={{ '--slide-duration': `${slideDuration}ms` } as CSSProperties}
    >
      {images.map((image, index) => {
        const isActive = index === current
        const isLeaving = index === previous && !isActive
        if (!isActive && !isLeaving && index !== (current + 1) % count) return null
        const className = [
          'portal-carousel__slide',
          isActive && 'is-active',
          isLeaving && 'is-leaving',
        ]
          .filter(Boolean)
          .join(' ')

        return (
          <img
            key={image.src}
            {...heroImageSources(image.src)}
            alt=""
            aria-hidden="true"
            draggable={false}
            className={className}
            {...{ fetchpriority: isActive ? 'high' : 'low' }}
            decoding="async"
          />
        )
      })}

      <div className="portal-carousel__shade" aria-hidden="true" />

      <div className="portal-carousel__content">{children}</div>

      <div className="portal-carousel__product">
        <span className="portal-carousel__counter" aria-hidden="true">
          {String(current + 1).padStart(2, '0')} / {String(count).padStart(2, '0')}
        </span>
        {currentImage.title && (
          <span className="portal-carousel__product-name">{currentImage.title}</span>
        )}
      </div>

      {count > 1 && (
        <button
          type="button"
          className="portal-carousel__toggle"
          aria-label={paused ? 'Play slideshow' : 'Pause slideshow'}
          onClick={() => setPausedChoice(!paused)}
        >
          {paused ? <Play size={18} aria-hidden="true" /> : <Pause size={18} aria-hidden="true" />}
        </button>
      )}

      {/* Announced only while paused, so autoplay does not interrupt screen readers every few seconds. */}
      <p className="sr-only" aria-live={paused ? 'polite' : 'off'}>
        {`Product ${current + 1} of ${count}: ${currentImage.title ?? currentImage.alt ?? ''}`}
      </p>
    </section>
  )
}
