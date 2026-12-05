import * as React from "react"
import { usePrefersReducedMotion } from '../usePrefersReducedMotion'

export type Slide = {
  image: string
  title?: string
  caption?: string
  price?: string
  originalPrice?: string
  alt?: string
  link?: string
}

export type PolaroidLineCarouselProps = {
  slides: Slide[]
  /** Any CSS length. Default 100svh. */
  height?: number | string
  /** Width of a print in px (it shrinks on narrow screens). */
  cardWidth?: number
  /** How far the string sags in the middle, px. */
  sag?: number
  /** How much the prints swing; 0 holds them still. */
  swing?: number
  /** ms per print; 0 turns autoplay off. It waits while someone is interacting. */
  autoplay?: number
  /** Colour of the string and pegs. */
  string?: string
  ink?: string
  onActivate?: (slide: Slide) => void
  className?: string
  style?: React.CSSProperties
  ariaLabel?: string
}

function clamp(v: number, a: number, b: number): number {
  return Math.min(b, Math.max(a, v))
}

/** Height of a string sagging by `sag` between (0, y0) and (w, y0), at x. */
function stringY(x: number, w: number, y0: number, sag: number): number {
  const t = clamp(x / w, 0, 1)
  return y0 + 4 * sag * t * (1 - t)
}

/** One step of a critically damped spring toward target. */
function springStep(x: number, v: number, target: number, dt: number, k = 70): [number, number] {
  const c = 2 * Math.sqrt(k)
  const nv = v + (k * (target - x) - c * v) * dt
  return [x + nv * dt, nv]
}

/** One step of a print's swing. lineVel is the prints' on-screen speed (px/s, + = moving right); a print lags behind the motion, is pulled back by gravity and damped. */
function swingStep(a: number, w: number, lineVel: number, dt: number, gain: number): [number, number] {
  const nw = w + (-38 * a - 4.2 * w + lineVel * 0.0034 * gain) * dt
  return [clamp(a + nw * dt, -0.6, 0.6), nw]
}

/** Index of the print nearest the centre for a line offset. */
function nearestAt(off: number, spacing: number, n: number): number {
  return clamp(Math.round(off / spacing), 0, Math.max(0, n - 1))
}

const PL_CSS = [
  ".pl-root{position:relative;width:100%;overflow:hidden;color:var(--pl-ink);user-select:none;-webkit-user-select:none;touch-action:pan-y;outline:none;cursor:grab}",
  ".pl-root[data-drag='1']{cursor:grabbing}",
  ".pl-root:focus-visible{box-shadow:inset 0 0 0 2px var(--pl-ink)}",
  ".pl-string{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;overflow:visible}",
  ".pl-card{position:absolute;left:0;top:0;width:var(--pl-cw);transform-origin:50% 0;will-change:transform;cursor:inherit}",
  ".pl-print{margin-top:10px;background:#fbfaf7;padding:10px 10px 0;box-shadow:0 1px 2px rgba(0,0,0,.12),0 18px 30px -16px rgba(0,0,0,.4);transition:transform .5s cubic-bezier(.2,.7,.2,1),filter .5s ease}",
  ".pl-card[data-on='0'] .pl-print{transform:scale(.9);filter:saturate(.7) brightness(.96)}",
  ".pl-shot{position:relative;aspect-ratio:1;overflow:hidden;background:#d9d5cc}",
  ".pl-shot img{position:absolute;inset:0;width:100%;height:100%;max-width:none;object-fit:cover;display:block;pointer-events:none}",
  ".pl-card[data-offer]{cursor:pointer}.pl-price{display:flex;justify-content:center;gap:.55rem;padding:0 6px 10px;color:#17302e;font-size:14px}.pl-price del{opacity:.75}",
  ".pl-note{height:46px;display:flex;align-items:center;justify-content:center;padding:0 6px;font:italic 400 15px/1.1 ui-serif,Georgia,'Times New Roman',serif;color:#3b3833;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".pl-peg{position:absolute;left:50%;top:0;width:10px;height:26px;margin-left:-5px;border-radius:2px;background:linear-gradient(90deg,#c9a67a,#e3c9a1 45%,#b8915f);box-shadow:0 2px 3px rgba(0,0,0,.25)}",
  ".pl-peg::after{content:'';position:absolute;left:4px;top:8px;width:2px;height:7px;background:rgba(80,60,30,.45);border-radius:1px}",
  ".pl-bar{position:absolute;left:clamp(16px,4vw,56px);right:clamp(16px,4vw,56px);bottom:clamp(20px,4vh,40px);display:flex;align-items:center;gap:clamp(12px,2vw,24px);cursor:default}",
  ".pl-cap{flex:1;min-width:0;overflow:hidden;padding-bottom:.15em}",
  ".pl-cap>*{display:block;animation:pl-in .55s cubic-bezier(.2,.8,.2,1) both}",
  ".pl-title{font:500 clamp(18px,2.2vw,26px)/1.15 ui-serif,Georgia,'Times New Roman',serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".pl-sub{margin-top:4px;font:400 13px/1.4 ui-sans-serif,system-ui,sans-serif;color:var(--pl-muted)}",
  ".pl-count{font:500 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.14em;color:var(--pl-muted)}",
  ".pl-count b{color:var(--pl-ink);font-weight:500}",
  ".pl-btn{appearance:none;width:40px;height:40px;border-radius:50%;border:1px solid var(--pl-line);background:transparent;color:inherit;display:grid;place-items:center;cursor:pointer;transition:background .2s ease,color .2s ease}",
  ".pl-btn:hover{background:var(--pl-ink);color:#fbfaf7}",
  ".pl-btn:focus-visible{outline:2px solid var(--pl-ink);outline-offset:2px}",
  ".pl-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}",
  "@keyframes pl-in{from{transform:translateY(100%);opacity:0}to{transform:none;opacity:1}}",
  "@media(max-width:768px){.pl-bar{left:14px;right:14px;bottom:18px;gap:10px;flex-wrap:wrap}.pl-cap{flex-basis:100%;text-align:center;order:-1}.pl-title{font-size:19px;white-space:normal}.pl-sub{font-size:12px;line-height:1.35}.pl-count{margin-right:auto}.pl-btn{width:38px;height:38px;flex-shrink:0}.pl-note{height:38px;font-size:13px}.pl-print{padding:8px 8px 0;margin-top:8px}}",
  "@media(max-width:420px){.pl-bar{bottom:14px}.pl-btn{width:36px;height:36px}.pl-title{font-size:17px}.pl-note{font-size:12px}}",
  // Keep the mobile Offers carousel separate from other carousel instances.
  "@media(max-width:768px){#gift-offer .pl-root{isolation:isolate;min-height:440px}#gift-offer .pl-bar{left:12px;right:12px;bottom:16px;justify-content:center;gap:8px;z-index:1000}#gift-offer .pl-cap{flex:0 0 100%;text-align:center;order:-1}#gift-offer .pl-title,#gift-offer .pl-sub{overflow-wrap:anywhere}#gift-offer .pl-sub{color:color-mix(in srgb,var(--pl-ink) 80%,transparent)}#gift-offer .pl-btn{box-sizing:border-box;min-width:44px;min-height:44px;flex-shrink:0}#gift-offer .pl-offer-details{border-radius:999px;white-space:nowrap;max-width:100%;font-size:13px}#gift-offer .pl-print{box-sizing:border-box}#gift-offer .pl-price{flex-wrap:wrap;gap:4px;padding-bottom:8px}}",
  "@media (prefers-reduced-motion:reduce){.pl-cap>*{animation:none}.pl-print{transition:none}}",
].join("\n")

export default function PolaroidLineCarousel({
  slides,
  height = "clamp(430px, 55vw, 620px)",
  cardWidth = 300,
  sag = 46,
  swing = 1,
  autoplay = 1500,
  string = "#8a7f72",
  ink = "var(--color-foreground, #161513)",
  onActivate,
  className,
  style,
  ariaLabel = "Image carousel",
}: PolaroidLineCarouselProps) {
  const n = slides.length
  const [active, setActive] = React.useState(0)
  const [dragging, setDragging] = React.useState(false)
  const [inViewport, setInViewport] = React.useState(false)
  const [size, setSize] = React.useState({ w: 1200, h: 800, cw: cardWidth, mobileOffer: false })
  const rootRef = React.useRef(null as HTMLDivElement | null)
  const reduce = usePrefersReducedMotion()
  const cards = React.useRef([] as (HTMLDivElement | null)[])
  const sim = React.useRef({ off: 0, vel: 0, target: 0, a: [] as number[], w: [] as number[] })
  const drag = React.useRef(null as null | { x: number; off: number; lx: number; lt: number; v: number; moved: boolean })
  const lastTouch = React.useRef(0)
  const activeRef = React.useRef(0)
  const opts = React.useRef({ swing })
  opts.current = { swing }

  const spacing = size.cw * 1.08
  const stringTop = size.mobileOffer
    ? Math.min(34, Math.max(24, size.h * 0.07))
    : size.w <= 768 ? Math.max(30, size.h * 0.085) : Math.max(40, size.h * 0.2)
  const effectiveSag = size.mobileOffer ? Math.min(sag, 28) : sag
  const goTo = React.useCallback(
    (i: number) => {
      sim.current.target = clamp(i, 0, n - 1) * spacing
    },
    [n, spacing],
  )

  React.useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const bar = root.querySelector<HTMLElement>(".pl-bar")
    const media = window.matchMedia("(max-width: 768px)")
    const measure = () => {
      const w = root.clientWidth
      const h = root.clientHeight
      if (!w || !h) return

      const mobileOffer = media.matches && root.closest("#gift-offer") !== null
      const fraction = w <= 480 ? (mobileOffer ? 0.60 : 0.72) : w <= 768 ? 0.57 : 0.42
      let cw: number

      if (mobileOffer) {
        // Reserve the real caption/button height, string and print chrome.
        const top = Math.min(34, Math.max(24, h * 0.07))
        const barHeight = bar?.offsetHeight ?? 100
        const available = h - barHeight - 16 - top - Math.min(sag, 28) - 84 - 12
        // Allow for the lower corner of a swinging print.
        const maxByHeight = available / 1.08
        cw = Math.floor(Math.max(80, Math.min(cardWidth, w * fraction, maxByHeight)))
      } else {
        const maxByHeight = Math.max(150, h - (w <= 768 ? 210 : 180))
        cw = Math.round(Math.max(150, Math.min(cardWidth, w * fraction, maxByHeight)))
      }

      setSize(current => current.w === w && current.h === h && current.cw === cw && current.mobileOffer === mobileOffer
        ? current : { w, h, cw, mobileOffer })
    }
    const ro = new ResizeObserver(measure)
    ro.observe(root)
    if (bar) ro.observe(bar)
    media.addEventListener("change", measure)
    measure()
    return () => {
      ro.disconnect()
      media.removeEventListener("change", measure)
    }
  }, [cardWidth, sag])

  // Keep a print centred when the viewport or the offer list changes.
  React.useEffect(() => {
    const index = clamp(activeRef.current, 0, Math.max(0, n - 1))
    sim.current.target = index * spacing
    sim.current.off = sim.current.target
    sim.current.vel = 0
    activeRef.current = index
    setActive(index)
  }, [n, spacing])

  // the simulation, written straight to the DOM each frame
  React.useEffect(() => {
    const root = rootRef.current
    if (!root) return
    let visible = true
    let raf = 0
    let prev = performance.now()
    const S = sim.current
    const frame = (now: number) => {
      raf = 0
      if (!visible) return
      const dt = Math.min(0.033, (now - prev) / 1000)
      prev = now
      const { w, cw } = size
      const d = drag.current
      let lineVel: number
      if (d && d.moved) {
        lineVel = d.v * 1000
      } else {
        const before = S.off
        ;[S.off, S.vel] = springStep(S.off, S.vel, S.target, dt)
        lineVel = -(S.off - before) / Math.max(dt, 1e-3)
      }
      const o = opts.current
      const g = reduce ? 0 : o.swing
      const near = nearestAt(S.off, spacing, n)
      for (let i = 0; i < n; i++) {
        const el = cards.current[i]
        if (!el) continue
        const x = w / 2 + i * spacing - S.off
        if (x < -cw * 1.5 || x > w + cw * 1.5) {
          el.style.visibility = "hidden"
          continue
        }
        el.style.visibility = "visible"
        let a = S.a[i] || 0
        let av = S.w[i] || 0
        ;[a, av] = swingStep(a, av, lineVel, dt, g)
        if (g) a += Math.sin(now / 1300 + i * 1.7) * 0.0009 * g
        // Preserve the swing, but limit its amplitude on mobile Offers.
        if (size.mobileOffer) a = clamp(a, -0.16, 0.16)
        S.a[i] = a
        S.w[i] = av
        const y = stringY(x, w, stringTop, effectiveSag) - 6
        el.style.transform = "translate(" + (x - cw / 2).toFixed(1) + "px," + y.toFixed(1) + "px) rotate(" + a.toFixed(4) + "rad)"
        el.style.zIndex = String(i === near ? n + 1 : n - Math.abs(i - near))
      }
      if (near !== activeRef.current) {
        activeRef.current = near
        setActive(near)
      }
      raf = requestAnimationFrame(frame)
    }
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting
      setInViewport(visible)
      if (visible && !raf) {
        prev = performance.now()
        raf = requestAnimationFrame(frame)
      }
    })
    io.observe(root)
    raf = requestAnimationFrame(frame)
    return () => {
      cancelAnimationFrame(raf)
      io.disconnect()
    }
  }, [size, spacing, n, stringTop, effectiveSag, reduce])

  // autoplay, back to the first print after the last
  React.useEffect(() => {
    if (!autoplay || n < 2 || !inViewport || reduce) return
    const t = window.setInterval(() => {
      if (document.hidden || drag.current || performance.now() - lastTouch.current < autoplay) return
      goTo(activeRef.current >= n - 1 ? 0 : activeRef.current + 1)
    }, autoplay)
    return () => window.clearInterval(t)
  }, [autoplay, n, goTo, inViewport, reduce])

  const onDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest(".pl-bar")) return
    lastTouch.current = performance.now()
    drag.current = { x: e.clientX, off: sim.current.off, lx: e.clientX, lt: e.timeStamp, v: 0, moved: false }
  }
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d) return
    const dx = e.clientX - d.x
    if (!d.moved && Math.abs(dx) > 5) {
      d.moved = true
      setDragging(true)
      rootRef.current?.setPointerCapture(e.pointerId)
    }
    if (!d.moved) return
    const dt = Math.max(1, e.timeStamp - d.lt)
    d.v = 0.7 * ((e.clientX - d.lx) / dt) + 0.3 * d.v
    d.lx = e.clientX
    d.lt = e.timeStamp
    const max = (n - 1) * spacing
    let off = d.off - dx
    if (off < 0) off *= 0.35
    if (off > max) off = max + (off - max) * 0.35
    sim.current.off = off
  }
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current
    drag.current = null
    lastTouch.current = performance.now()
    if (!d) return
    if (d.moved) {
      setDragging(false)
      sim.current.vel = -d.v * 1000
      goTo(nearestAt(sim.current.off - d.v * 180, spacing, n))
      return
    }
    const card = (e.target as HTMLElement).closest("[data-i]")
    if (card) {
      const index = Number(card.getAttribute("data-i"))
      goTo(index)
      const slide = slides[index]
      if (slide?.link) onActivate?.(slide)
    }
  }
  const step = (dir: number) => {
    lastTouch.current = performance.now()
    goTo(clamp(activeRef.current + dir, 0, n - 1))
  }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return
    if (e.key === "ArrowRight") step(1)
    else if (e.key === "ArrowLeft") step(-1)
    else if ((e.key === "Enter" || e.key === " ") && s.link) {
      e.preventDefault()
      onActivate?.(s)
    }
    else return
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") e.preventDefault()
  }

  const s = slides[active] || {}

  return (
    <div
      ref={rootRef}
      className={["pl-root", className].filter(Boolean).join(" ")}
      style={{
        height,
        ["--pl-ink" as string]: ink,
        ["--pl-muted" as string]: "color-mix(in srgb, var(--pl-ink) 55%, transparent)",
        ["--pl-line" as string]: "color-mix(in srgb, var(--pl-ink) 18%, transparent)",
        ["--pl-cw" as string]: size.cw + "px",
        ...style,
      }}
      data-drag={dragging ? "1" : "0"}
      role="region"
      aria-roledescription="carousel"
      aria-label={ariaLabel}
      tabIndex={0}
      onKeyDown={onKey}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      <style>{PL_CSS}</style>
      <svg className="pl-string" aria-hidden="true">
        <path d={`M0 ${stringTop} Q${size.w / 2} ${stringTop + 2 * effectiveSag} ${size.w} ${stringTop}`}
          fill="none" stroke={string} strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      {slides.map((sl, i) => (
        <div key={i} className="pl-card" data-i={i} data-offer={sl.link ? true : undefined} data-on={i === active ? "1" : "0"} ref={(el) => void (cards.current[i] = el)} aria-hidden={i === active ? undefined : true}>
          <div className="pl-print">
            <div className="pl-shot"><img src={sl.image} alt={sl.alt || sl.title || ""} loading="lazy" decoding="async" draggable={false} /></div>
            <div className="pl-note">{sl.title || ""}</div>
            {sl.price && <div className="pl-price"><strong>{sl.price}</strong>{sl.originalPrice && <del>{sl.originalPrice}</del>}</div>}
          </div>
          <div className="pl-peg" />
        </div>
      ))}
      <div className="pl-bar">
        {s.link && <button type="button" className="pl-btn pl-offer-details" style={{ width: 'auto', paddingInline: 12 }} onClick={() => onActivate?.(s)}>View offer details</button>}
        <div className="pl-cap" key={active} aria-hidden="true">
          {s.title ? <span className="pl-title">{s.title}</span> : null}
          {s.caption ? <span className="pl-sub">{s.caption}</span> : null}
        </div>
        <button type="button" className="pl-btn" aria-label="Previous" onClick={() => step(-1)}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M10 3 5 8l5 5" stroke="currentColor" strokeWidth="1.4" />
          </svg>
        </button>
        <button type="button" className="pl-btn" aria-label="Next" onClick={() => step(1)}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="m6 3 5 5-5 5" stroke="currentColor" strokeWidth="1.4" />
          </svg>
        </button>
      </div>
      <div className="pl-sr" aria-live="polite">
        {"Print " + (active + 1) + " of " + n + (s.title ? ": " + s.title : "") + (s.link ? ". Press Enter to view offer details." : "")}
      </div>
    </div>
  )
}
