import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronsUpDown, Globe, Search } from 'lucide-react'
import type { Country } from '../data/countries'
import { flagEmoji, flagsSupported, moveActive, pickerLabel, searchCountries, tabLanding } from '../data/countryPicker'
import './CountryPicker.css'

const Flag = ({ country, emoji }: { country: Country; emoji: boolean }) => (
  // Either the flag or the two letters, never both; the name beside it already says the country.
  <span className="ks-flag" aria-hidden="true">{emoji ? flagEmoji(country.code) : <span className="ks-flag-code">{country.code}</span>}</span>
)

// The country-code button of a phone field and the card it opens: a search box over a scrolling list (WAI-ARIA combobox + listbox).
export function CountryPicker({ current, pinned, rest, status, onOpen, onPick }: {
  current?: Country
  pinned: Country[]
  rest: Country[]
  status: 'loading' | 'ready' | 'failed'
  onOpen: () => void
  onPick: (country: Country) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [place, setPlace] = useState<CSSProperties>({})
  const [emoji] = useState(flagsSupported)
  const id = useId()
  const root = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const all = [...pinned, ...rest]
  const items = searchCountries(all, query)
  const option = (index: number) => `${id}-option-${index}`

  function show() {
    setQuery('')
    setActive(Math.max(0, all.findIndex(country => country.code === current?.code)))
    setOpen(true)
    onOpen()
  }
  function close(refocus: boolean) {
    setOpen(false)
    if (refocus) button.current?.focus()
  }
  function pick(country: Country) {
    onPick(country)
    setOpen(false)
    // The number is what the visitor types next.
    numberInput()?.focus()
  }
  const numberInput = () => root.current?.closest('.ks-field-row')?.querySelector<HTMLInputElement>(':scope > input')

  // The card is fixed to the screen (a form's own scrolling box cannot clip it), the field's width, on the side with more room,
  // and no taller than that room, so it is never cut off at the top or bottom of the screen.
  useLayoutEffect(() => {
    if (!open) return
    const measure = () => {
      const box = (root.current?.closest('.ks-field-row') ?? root.current)?.getBoundingClientRect()
      if (!box) return
      const gap = 4
      const below = window.innerHeight - box.bottom - gap - 8
      const above = box.top - gap - 8
      const upward = below < 300 && above > below
      setPlace({ left: box.left, width: box.width, maxHeight: Math.max(160, Math.min(300, upward ? above : below)),
        ...(upward ? { bottom: window.innerHeight - box.top + gap } : { top: box.bottom + gap }) })
    }
    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true) // any scrolling box the field sits in
    return () => { window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true) }
  }, [open])

  useEffect(() => { if (open) search.current?.focus({ preventScroll: true }) }, [open])

  // A click or tap outside closes it.
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Node
      if (!root.current?.contains(target) && !card.current?.contains(target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  // Keep the highlighted row in view inside the card (the page itself does not scroll).
  useEffect(() => {
    const row = open ? list.current?.children[active] as HTMLElement | undefined : undefined
    const box = list.current
    if (!row || !box) return
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = row.offsetTop + row.offsetHeight - box.clientHeight
  }, [open, active, query])

  function keys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return }
    if (event.key === 'Tab') {
      event.preventDefault()
      setOpen(false)
      ;(tabLanding(event.shiftKey) === 'button' ? button.current : numberInput())?.focus()
      return
    }
    if (event.key === 'Enter') { event.preventDefault(); if (items[active]) pick(items[active]); return }
    const next = moveActive(event.key, active, items.length)
    if (next !== null) { event.preventDefault(); setActive(next) }
  }

  const note = status === 'failed' ? 'The country list could not be loaded. Try again later.'
    : status === 'loading' && !rest.length ? 'Loading countries…'
      : !items.length ? 'No country matches your search.' : ''

  return <span className="ks-country" ref={root}>
    <button ref={button} type="button" className="ks-country-button" aria-haspopup="listbox" aria-expanded={open}
      aria-controls={open ? id + '-list' : undefined} aria-label={pickerLabel(current)}
      onClick={() => (open ? close(false) : show())}
      onKeyDown={event => { if (event.key === 'ArrowDown' && !open) { event.preventDefault(); show() } }}>
      {current?.dial ? <><Flag country={current} emoji={emoji} /><span>+{current.dial}</span></> : <><Globe size={18} aria-hidden="true" /><span>Code</span></>}
      <ChevronsUpDown size={16} aria-hidden="true" />
    </button>
    {open && createPortal(<div ref={card} className="ks-country-card" style={place}>
      <div className="ks-country-search">
        <Search size={18} aria-hidden="true" />
        {/* data-unchecked: this is a search box, not a field of the form, so the form checks leave it alone. */}
        <input ref={search} type="text" role="combobox" aria-expanded="true" aria-controls={id + '-list'} aria-autocomplete="list"
          aria-activedescendant={items.length ? option(active) : undefined} aria-label="Search for countries" placeholder="Search for countries"
          autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={40} value={query} data-unchecked=""
          onChange={event => { setQuery(event.target.value); setActive(0) }} onKeyDown={keys} />
      </div>
      <ul ref={list} id={id + '-list'} role="listbox" aria-label="Countries">
        {items.map((country, index) => <li key={country.code} id={option(index)} role="option" aria-selected={country.code === current?.code}
          data-active={index === active || undefined} className={!query.trim() && index === pinned.length ? 'is-first-listed' : undefined}
          onMouseDown={event => event.preventDefault()} onMouseMove={() => { if (index !== active) setActive(index) }} onClick={() => pick(country)}>
          <Flag country={country} emoji={emoji} /><span className="ks-country-name">{country.name}</span><span className="ks-country-dial">+{country.dial}</span>
        </li>)}
      </ul>
      {note && <p className="ks-country-note" role="status">{note}</p>}
    </div>, root.current?.closest('dialog') ?? document.body)}
  </span>
}
