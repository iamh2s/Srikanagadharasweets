import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { cloudinaryMedia, heroImageSources, optimizedCloudinaryImage } from '../../../../shared/cloudinaryMedia'
import { usePrefersReducedMotion } from '../../../components/usePrefersReducedMotion'
import cashewsPoster from './cashews-fall.jpg'
import cashewsVideo from './cashews-fall.mp4'
import type { Story } from './layout'
import milkPoster from './milk-pour.jpg'
import milkVideo from './milk-pour.mp4'
import stirPoster from './paste-stir.jpg'
import stirVideo from './paste-stir.mp4'
import './KitchenStory.css'

const KitchenExperience = lazy(() => import('./KitchenExperience'))

const chapters = [
  { step: 'Fresh milk', title: 'It begins with', accent: 'fresh milk.', text: 'Milk is poured into a copper kadai and slowly warmed.' },
  { step: 'Cashews', title: 'Then come the', accent: 'cashews.', text: 'Cashews drop into the warm milk and are stirred into a smooth paste.' },
  { step: 'Rolling', title: 'Rolled out', accent: 'thin and even.', text: 'The soft dough is spread on a board and rolled flat.' },
  { step: 'Cutting', title: 'Cut into', accent: 'diamonds.', text: 'Each piece takes the shape Kaju Katli is known for.' },
  { step: 'Silver leaf', title: 'Finished with', accent: 'silver.', text: 'A thin silver leaf gives every piece its shine.' },
  { step: 'Sri Kanagadhara Sweets', title: 'Made to be', accent: 'shared.', text: 'Packed into a gift box, ready for the people you love.' },
]

// three.js needs WebGL 2. Checked once, before the 3D code is downloaded.
function hasWebGL2() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    return gl !== null
  } catch {
    return false
  }
}

/** If the 3D code or WebGL fails, the chapters stay as plain text. */
class Fallback extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch() {
    this.props.onFail()
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

type Mode = 'wait' | 'load' | 'ready' | 'static'

/**
 * The making of Kaju Katli in six scroll-driven chapters: real footage of the milk, the cashews, the finished sweets and the gift box,
 * with a 3D kitchen for the rolling and cutting. Plain text for reduced motion or no WebGL.
 */
export function KitchenStory() {
  const reducedMotion = usePrefersReducedMotion()
  const [mode, setMode] = useState<Mode>('wait')
  const [story] = useState<Story>(() => ({ t: 0, right: 1 }))
  const [drawing, setDrawing] = useState(false)
  const track = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLOListElement>(null)
  const bar = useRef<HTMLSpanElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const three = useRef<HTMLDivElement>(null)
  const milk = useRef<HTMLVideoElement>(null)
  const cashews = useRef<HTMLVideoElement>(null)
  const stir = useRef<HTMLVideoElement>(null)
  const katli = useRef<HTMLVideoElement>(null)
  const box = useRef<HTMLImageElement>(null)
  const plain = reducedMotion || mode === 'static'
  const near = !plain && mode !== 'wait'

  // Start loading the 3D and the footage after the page has finished loading, once the story is close to the screen.
  useEffect(() => {
    if (plain || mode !== 'wait') return
    if (!hasWebGL2()) {
      setMode('static')
      return
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      setMode('load')
    }, { rootMargin: '100% 0px' })
    const start = () => observer.observe(track.current!)
    if (document.readyState === 'complete') start()
    else window.addEventListener('load', start, { once: true })
    return () => {
      window.removeEventListener('load', start)
      observer.disconnect()
    }
  }, [plain, mode])

  // The scroll timeline is small and loads ahead of three.js, so the words and footage move straight away.
  useEffect(() => {
    if (!near) return
    let active = true, stop: (() => void) | undefined
    import('./storyTimeline').then(({ playStory }) => {
      if (!active) return
      stop = playStory({
        story, track: track.current!, chapters: list.current!, bar: bar.current!, canvas: canvas.current!,
        three: three.current!, milk: milk.current!, cashews: cashews.current!, stir: stir.current!, katli: katli.current!, box: box.current!,
        onThree: setDrawing,
      })
    }, () => setMode('static'))
    return () => {
      active = false
      stop?.()
    }
  }, [near, story])

  return (
    <section className={`ks-kitchen ${plain ? 'ks-kitchen--plain' : 'ks-kitchen--live'}`} aria-labelledby="kitchen-title">
      <div className="ks-kitchen__track" ref={track}>
        <div className="ks-kitchen__stage">
          {!plain && (
            <div className="ks-kitchen__canvas" aria-hidden="true" ref={canvas}>
              {mode !== 'ready' && <p className="ks-kitchen__loading">Preparing the kitchen…</p>}
              <div className="ks-kitchen__three" ref={three}>
                {near && (
                  <Fallback onFail={() => setMode('static')}>
                    <Suspense fallback={null}>
                      <KitchenExperience story={story} drawing={drawing} onReady={() => setMode('ready')} />
                    </Suspense>
                  </Fallback>
                )}
              </div>
              {near && (
                <>
                  <video ref={milk} className="ks-kitchen__media ks-kitchen__media--milk" src={milkVideo} poster={milkPoster}
                    muted playsInline preload="auto" disablePictureInPicture />
                  <video ref={cashews} className="ks-kitchen__media" src={cashewsVideo} poster={cashewsPoster}
                    muted playsInline preload="none" disablePictureInPicture />
                  <video ref={stir} className="ks-kitchen__media" src={stirVideo} poster={stirPoster}
                    muted playsInline preload="none" disablePictureInPicture />
                  <video ref={katli} className="ks-kitchen__media" src={cloudinaryMedia('/Video/kajukatli.mp4')}
                    poster={optimizedCloudinaryImage('/products/kaju-katli.webp', 960)} muted loop playsInline preload="none" disablePictureInPicture />
                  <img ref={box} className="ks-kitchen__media" {...heroImageSources('/brand/sweetbox.webp')} alt="" decoding="async" />
                </>
              )}
            </div>
          )}
          <header className="ks-kitchen__head">
            <p className="ks-about-kicker">From our kitchen</p>
            <h2 id="kitchen-title">How Kaju Katli <em>comes together.</em></h2>
          </header>
          <ol className="ks-kitchen__chapters" ref={list}>
            {chapters.map((chapter, i) => (
              <li className="ks-kitchen__chapter" key={chapter.step}>
                <p className="ks-about-kicker"><span aria-hidden="true">{`0${i + 1} · `}</span>{chapter.step}</p>
                <h3>{chapter.title} <em>{chapter.accent}</em></h3>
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
