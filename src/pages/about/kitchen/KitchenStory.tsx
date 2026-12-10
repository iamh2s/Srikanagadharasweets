import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { usePrefersReducedMotion } from '../../../components/usePrefersReducedMotion'
import './KitchenStory.css'

const KitchenExperience = lazy(() => import('./KitchenExperience'))

const chapters = [
  { step: 'Fresh milk', title: 'It begins with', accent: 'fresh milk.', text: 'Milk is poured into a warm brass kadai and stirred with care.' },
  { step: 'Cashews', title: 'Then come the', accent: 'cashews.', text: 'Cashews go in and are mixed until the blend turns smooth.' },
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

/** The making of Kaju Katli in six scroll-driven 3D chapters, with a plain-text version for reduced motion or no WebGL. */
export function KitchenStory() {
  const reducedMotion = usePrefersReducedMotion()
  const [mode, setMode] = useState<Mode>('wait')
  const track = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLOListElement>(null)
  const bar = useRef<HTMLSpanElement>(null)
  const plain = reducedMotion || mode === 'static'

  // Start loading the 3D after the page has finished loading, once the story is close to the screen.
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

  return (
    <section className={`ks-kitchen ${plain ? 'ks-kitchen--plain' : 'ks-kitchen--live'}`} aria-labelledby="kitchen-title">
      <div className="ks-kitchen__track" ref={track}>
        <div className="ks-kitchen__stage">
          {!plain && (
            <div className="ks-kitchen__canvas" aria-hidden="true">
              {mode !== 'ready' && <p className="ks-kitchen__loading">Preparing the kitchen…</p>}
              {mode !== 'wait' && (
                <Fallback onFail={() => setMode('static')}>
                  <Suspense fallback={null}>
                    <KitchenExperience track={track} chapters={list} bar={bar} onReady={() => setMode('ready')} />
                  </Suspense>
                </Fallback>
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
