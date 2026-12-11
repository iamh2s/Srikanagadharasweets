import { useEffect, useRef, useState } from 'react'
import { usePrefersReducedMotion } from '../../../components/usePrefersReducedMotion'
import boxPoster from './box-fill.jpg'
import boxVideo from './box-fill.mp4'
import cashewsPoster from './cashews-fall.jpg'
import cashewsVideo from './cashews-fall.mp4'
import cutPoster from './dough-cut.jpg'
import cutVideo from './dough-cut.mp4'
import rollPoster from './dough-roll.jpg'
import rollVideo from './dough-roll.mp4'
import decoratePoster from './katli-decorate.jpg'
import decorateVideo from './katli-decorate.mp4'
import milkPoster from './milk-pour.jpg'
import milkVideo from './milk-pour.mp4'
import stirPoster from './paste-stir.jpg'
import stirVideo from './paste-stir.mp4'
import './KitchenStory.css'

const chapters = [
  { step: 'Fresh milk', title: 'It begins with', accent: 'fresh milk.', text: 'Milk is poured into a copper kadai and slowly warmed.' },
  { step: 'Cashews', title: 'Then come the', accent: 'cashews.', text: 'Cashews drop into the warm milk and are stirred into a smooth paste.' },
  { step: 'Rolling', title: 'Rolled out', accent: 'thin and even.', text: 'The soft dough is spread on a board and rolled flat.' },
  { step: 'Cutting', title: 'Cut into', accent: 'diamonds.', text: 'Each piece takes the shape Kaju Katli is known for.' },
  { step: 'Silver leaf', title: 'Finished with', accent: 'silver.', text: 'A thin silver leaf gives every piece its shine.' },
  { step: 'Sri Kanagadhara Sweets', title: 'Made to be', accent: 'shared.', text: 'Packed into a gift box, ready for the people you love.' },
]

// The footage in story order: one video a chapter, two for chapter 2. Each poster is its video's first frame.
const footage = [
  [milkVideo, milkPoster], [cashewsVideo, cashewsPoster], [stirVideo, stirPoster], [rollVideo, rollPoster],
  [cutVideo, cutPoster], [decorateVideo, decoratePoster], [boxVideo, boxPoster],
]

type Mode = 'wait' | 'live' | 'static'
// The visitor asked their browser to save data: the story shows each video's poster, and no footage is fetched.
const saveData = () => (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true

/** The making of Kaju Katli in six chapters of real footage that follows the scroll. Plain text for reduced motion or a failed load. */
export function KitchenStory() {
  const reducedMotion = usePrefersReducedMotion()
  const [mode, setMode] = useState<Mode>('wait')
  const [stills] = useState(saveData)
  const track = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLOListElement>(null)
  const bar = useRef<HTMLSpanElement>(null)
  const videos = useRef<(HTMLVideoElement | HTMLImageElement)[]>([])
  const plain = reducedMotion || mode === 'static'
  const live = !plain && mode === 'live'

  // Start loading the footage after the page has finished loading, once the story is close to the screen.
  useEffect(() => {
    if (plain || mode !== 'wait') return
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      setMode('live')
    }, { rootMargin: '100% 0px' })
    const start = () => observer.observe(track.current!)
    if (document.readyState === 'complete') start()
    else window.addEventListener('load', start, { once: true })
    return () => {
      window.removeEventListener('load', start)
      observer.disconnect()
    }
  }, [plain, mode])

  useEffect(() => {
    if (!live) return
    let active = true, stop: (() => void) | undefined
    import('./storyTimeline').then(({ playStory }) => {
      if (!active) return
      stop = playStory({ track: track.current!, chapters: list.current!, bar: bar.current!, videos: videos.current })
    }, () => setMode('static'))
    return () => {
      active = false
      stop?.()
    }
  }, [live])

  return (
    <section className={`ks-kitchen ${plain ? 'ks-kitchen--plain' : 'ks-kitchen--live'}`} aria-labelledby="kitchen-title">
      <div className="ks-kitchen__track" ref={track}>
        {/* The milk still shows at once, before the footage loads after the page. */}
        <div className="ks-kitchen__stage" style={plain ? undefined : { backgroundImage: `url(${milkPoster})` }}>
          {!plain && (
            <div className="ks-kitchen__canvas" aria-hidden="true">
              {live && footage.map(([video, poster], i) => stills
                ? <img key={poster} ref={element => { if (element) videos.current[i] = element }}
                  className={i === 0 ? 'ks-kitchen__media ks-kitchen__media--milk' : 'ks-kitchen__media'} src={poster} alt="" decoding="async" />
                : <video key={video} ref={element => { if (element) videos.current[i] = element }}
                  className={i === 0 ? 'ks-kitchen__media ks-kitchen__media--milk' : 'ks-kitchen__media'} src={video} poster={poster}
                  muted playsInline preload={i === 0 ? 'auto' : 'none'} disablePictureInPicture />
              )}
            </div>
          )}
          <header className="ks-kitchen__head">
            <p className="ks-about-kicker">From our kitchen</p>
            <h1 id="kitchen-title">How Kaju Katli <em>comes together.</em></h1>
          </header>
          <ol className="ks-kitchen__chapters" ref={list}>
            {chapters.map((chapter, i) => (
              <li className="ks-kitchen__chapter" key={chapter.step}>
                <p className="ks-about-kicker"><span aria-hidden="true">{`0${i + 1} · `}</span>{chapter.step}</p>
                <h2>{chapter.title} <em>{chapter.accent}</em></h2>
                <p>{chapter.text}</p>
              </li>
            ))}
          </ol>
          {!plain && <div className="ks-kitchen__progress" aria-hidden="true"><span ref={bar} /></div>}
        </div>
      </div>
    </section>
  )
}
