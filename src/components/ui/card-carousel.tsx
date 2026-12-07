import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight, ChevronLeft, ChevronRight } from 'lucide-react'
import { optimizedCloudinaryImage } from '../../../shared/cloudinaryMedia'
import { usePrefersReducedMotion } from '../usePrefersReducedMotion'
import './card-carousel.css'

export type CardCarouselImage = {
  src: string
  title: string
  route: string
}

type CardCarouselProps = {
  images: CardCarouselImage[]
  className?: string
  onSelect: (route: string) => void
}

export function CardCarousel({ images, className = '', onSelect }: CardCarouselProps) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const count = images.length
  const [{ index: activeIndex, animate }, setPosition] = useState({ index: count, animate: false })
  const [viewportWidth, setViewportWidth] = useState(0)
  const [isHovered, setIsHovered] = useState(false)
  const [isVisible, setIsVisible] = useState(false)
  const [hasFocus, setHasFocus] = useState(false)
  const reduceMotion = usePrefersReducedMotion()

  const select = useCallback((value: number, relative = false) => {
    if (!count) return
    setPosition(current => {
      const target = relative ? current.index + value : value
      const index = reduceMotion ? count + wrapIndex(target, count) : Math.max(0, Math.min(count * 3 - 1, target))
      return index === current.index ? current : { index, animate: !reduceMotion }
    })
  }, [count, reduceMotion])

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const resize = new ResizeObserver(([entry]) => {
      setViewportWidth(entry.contentRect.width)
    })
    const visibility = new IntersectionObserver(([entry]) => setIsVisible(entry.isIntersecting))
    resize.observe(viewport)
    visibility.observe(viewport)
    return () => {
      resize.disconnect()
      visibility.disconnect()
    }
  }, [])

  useEffect(() => {
    setPosition(current => ({ index: count ? count + wrapIndex(current.index, count) : 0, animate: false }))
  }, [count, reduceMotion])

  useEffect(() => {
    if (count < 2 || !isVisible || isHovered || hasFocus || reduceMotion) return

    const timer = window.setInterval(() => {
      if (!document.hidden) select(1, true)
    }, 4000)
    return () => window.clearInterval(timer)
  }, [count, isVisible, isHovered, hasFocus, reduceMotion, select])

  if (!count) return null

  const categoryIndex = wrapIndex(activeIndex, count)
  const slideWidth = viewportWidth <= 600 ? 124 : viewportWidth <= 900 ? 148 : 166
  const offset = (viewportWidth - slideWidth) / 2 - activeIndex * slideWidth
  const activeImage = images[categoryIndex]
  return (
    <div
      className={`category-carousel ${className}`.trim()}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      // Keyboard users get the same pause as mouse users while they work inside the carousel.
      onFocus={() => setHasFocus(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setHasFocus(false) }}
    >
      {/* The track moves by transform only; undo the scroll a browser adds when focus lands on a card off screen. */}
      <div className="category-carousel__viewport" ref={viewportRef} onScroll={event => { event.currentTarget.scrollLeft = 0 }}>
        <div
          className="category-carousel__track"
          data-snapping={animate ? undefined : 'true'}
          style={{ transform: `translateX(${offset}px)` }}
          onTransitionEnd={event => {
            if (event.target !== event.currentTarget || event.propertyName !== 'transform') return
            setPosition(current => current.index < count || current.index >= count * 2
              ? { index: count + wrapIndex(current.index, count), animate: false }
              : current)
          }}
        >
          {[-1, 0, 1].flatMap((copy) =>
            images.map((item, index) => {
              const slideIndex = (copy + 1) * images.length + index
              const isActive = activeIndex === slideIndex
              const distance = slideIndex - activeIndex
              // The copies either side exist only for the endless loop. They stay clickable for the mouse
              // (not inert) but are hidden from screen readers and the Tab order, so each category is reached once.
              const clone = copy !== 0

              return (
                <div
                  className="category-carousel__slide"
                  aria-hidden={clone || undefined}
                  key={`${copy}-${item.title}-${item.src}`}
                  style={{
                    width: slideWidth,
                    transform: `translateY(${isHovered ? Math.min(Math.abs(distance) * 5, 15) : 0}px)
                      rotate(${isHovered ? distance * 5 : 0}deg) scale(${isActive ? 1 : isHovered ? 0.82 : 0.9})`,
                    opacity: isActive ? 1 : 0.72,
                  }}
                >
                  <button
                    type="button"
                    className="category-carousel__image-button"
                    aria-label={`Select ${item.title}`}
                    aria-pressed={isActive}
                    tabIndex={clone ? -1 : undefined}
                    onClick={() => select(slideIndex)}
                    onFocus={clone ? undefined : () => select(slideIndex)}
                  >
                    <img src={optimizedCloudinaryImage(item.src, 320)} alt="" loading="lazy" decoding="async" />
                  </button>
                  <span className={isActive ? 'category-carousel__title is-active' : 'category-carousel__title'}>
                    {item.title}
                  </span>
                </div>
              )
            }),
          )}
        </div>
      </div>

      <div className="category-carousel__controls" aria-label="Category carousel controls">
        <button
          type="button"
          className="category-carousel__arrow"
          onClick={() => select(-1, true)}
          disabled={count < 2}
          aria-label="Previous category"
        >
          <ChevronLeft size={17} />
        </button>
        <div className="category-carousel__dots" aria-label="Choose a category">
          {images.map((item, index) => (
            <button
              type="button"
              key={item.title}
              className={index === categoryIndex ? 'category-carousel__dot is-active' : 'category-carousel__dot'}
              aria-label={`Show ${item.title}`}
              aria-current={index === categoryIndex ? 'true' : undefined}
              onClick={() => select(count + index)}
            />
          ))}
        </div>
        <button
          type="button"
          className="category-carousel__arrow"
          onClick={() => select(1, true)}
          disabled={count < 2}
          aria-label="Next category"
        >
          <ChevronRight size={17} />
        </button>
      </div>

      <a
        href={`/${activeImage.route}`}
        className="category-carousel__shop"
        onClick={event => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          onSelect(activeImage.route)
        }}
      >
        Shop {activeImage.title} <ArrowRight size={15} aria-hidden="true" />
      </a>
    </div>
  )
}

function wrapIndex(index: number, count: number) {
  return ((index % count) + count) % count
}

export default CardCarousel
