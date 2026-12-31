import { useEffect, useId, useRef, useState } from 'react'
import {
  ChevronDown,
  Heart,
  Menu,
  Search,
  ShoppingBag,
  UserRound,
  X,
} from 'lucide-react'
import { useLocation } from 'react-router-dom'
import { contactLinks } from '../data/storeContact'
import { logoImage } from '../data/logo'
import { sessionTimerDelay } from '../data/sessionTimer'
import { enquirySweets, getShopLinks } from '../data/storefront'
import type { CatalogCategory } from '../data/catalogClient'
import type { Product } from '../pages/ModulePages'
import { ProductSearch } from './ProductSearch'
import { firebaseSignInEnabled } from '../data/firebaseConfig'
import AdminAvatar from './AdminAvatar'
import { setSignedIn } from '../data/signedIn'
import './Navbar.css'

// The props and route keys match the Navbar component you supplied.
type NavItem = {
  label: string
  href: string
  route: string
  category?: string
}

export type NavbarProps = {
  page: string
  products: Product[]
  categories: CatalogCategory[]
  cartCount: number
  wishlistCount: number
  wishlistOnly: boolean
  searchOpen: boolean
  searchQuery: string
  onNavigate: (route: string, category?: string) => void
  onSearchToggle: () => void
  onSearchSubmit: (query: string) => void
  onWishlistToggle: () => void
  onCartOpen: () => void
}

const LEFT_ITEMS: NavItem[] = [
  { label: 'Home', href: '/', route: 'home' },
  { label: 'Shop', href: '/shop-all', route: 'shop-all', category: 'All' },
  { label: 'Special Offers', href: '/special-offers', route: 'special-offers' },
  { label: 'About Us', href: '/our-story', route: 'our-story' },
  { label: 'Contact', href: '/contact', route: 'contact' },
]

const ACCOUNT_ITEM: NavItem = { label: 'Your account', href: '/account', route: 'account' }

const dropdownLinks: Partial<Record<string, NavItem[]>> = {
  contact: contactLinks,
}

export function BrandMark({
  light = false,
  onNavigate,
}: {
  light?: boolean
  onNavigate?: () => void
}) {
  return (
    <a
      className={`ks-brand${light ? ' ks-brand--light' : ''}`}
      href="/"
      aria-label="Sri Kanagadhara Sweets — home"
      onClick={(event) => {
        if (!onNavigate) return
        event.preventDefault()
        onNavigate()
      }}
    >
      <img
        {...logoImage}
        alt="Sri Kanagadhara Sweets"
        width={300}
        height={300}
        draggable={false}
      />
    </a>
  )
}

function CountBadge({ count }: { count: number }) {
  if (count < 1) return null
  return (
    <span className="ks-count" aria-hidden="true">
      {count > 99 ? '99+' : count}
    </span>
  )
}

function insideMobilePanel(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('.ks-mobile-panel'))
}

function NavDropdown({ label, links, expandedId, mobile, active, onSelect, onOpen }: {
  label: string
  links: NavItem[]
  expandedId: string | null
  onOpen: (id: string) => void
  mobile: boolean
  active: boolean
  onSelect: (item: NavItem) => void
}) {
  const [mode, setMode] = useState<'hover' | 'click' | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const open = expandedId === panelId && mode !== null
  const location = useLocation()
  useEffect(() => setMode(null), [location.key])
  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (mobile && insideMobilePanel(event.target)) return
      if (event.target instanceof Node && !root.current?.contains(event.target)) setMode(null)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMode(null)
    }
    document.addEventListener('keydown', escape)
    const breakpoint = window.matchMedia('(min-width: 1000px)')
    const close = () => setMode(null)
    document.addEventListener('pointerdown', dismiss)
    breakpoint.addEventListener('change', close)
    return () => {
      document.removeEventListener('keydown', escape)
      document.removeEventListener('pointerdown', dismiss)
      breakpoint.removeEventListener('change', close)
    }
  }, [open, mobile])

  return <div ref={root} className={mobile ? 'ks-shop ks-shop-mobile' : 'ks-shop'}
    onPointerEnter={event => {
      if (!mobile && event.pointerType === 'mouse' && !open) {
        onOpen(panelId)
        setMode('hover')
      }
    }}
    onPointerLeave={event => {
      if (event.pointerType === 'mouse' && mode === 'hover' && !root.current?.contains(document.activeElement)) setMode(null)
    }}
    onBlur={event => {
      if (mobile && insideMobilePanel(event.relatedTarget)) return
      if (!event.currentTarget.contains(event.relatedTarget)) setMode(null)
    }}
    onKeyDown={event => {
      if (open && event.key === 'Escape') {
        event.stopPropagation()
        setMode(null)
        trigger.current?.focus()
      }
    }}>
    <button type="button" ref={trigger} className={`ks-shop-toggle ${mobile ? 'ks-mobile-link' : 'ks-nav-link'}${active ? ' is-active' : ''}`}
      aria-expanded={open} aria-controls={panelId} onClick={() => {
        if (!open) onOpen(panelId)
        setMode(open && mode === 'click' ? null : 'click')
      }}>
      {label} <ChevronDown size={14} aria-hidden="true" />
    </button>
    <ul id={panelId} hidden={!open} className="ks-shop-options">
      {links.map(link => <li key={link.href}><a href={link.href}
        aria-current={link.href.startsWith('/our-story')
          ? (location.pathname + location.hash === link.href ? (location.hash ? 'location' : 'page') : undefined)
          : (location.pathname === link.href.split('#')[0] ? 'page' : undefined)}
        onClick={event => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          setMode(null)
          onSelect(link)
        }}>{link.label}</a></li>)}
    </ul>
  </div>
}

function NavLink({
  item,
  active,
  mobile = false,
  onDropdownOpen,
  catalogueLinks,
  expandedId,
  onSelect,
}: {
  item: NavItem
  active: boolean
  mobile?: boolean
  catalogueLinks: NavItem[]
  expandedId: string | null
  onDropdownOpen: (id: string) => void
  onSelect: (item: NavItem) => void
}) {
  const links = item.route === 'shop-all' ? catalogueLinks : dropdownLinks[item.route]
  if (links) return (
    <NavDropdown label={item.label} links={links} expandedId={expandedId} active={active}
      mobile={mobile} onSelect={onSelect} onOpen={onDropdownOpen} />
  )
  return (
    <a
      href={item.href}
      className={`${mobile ? 'ks-mobile-link' : 'ks-nav-link'}${active ? ' is-active' : ''}`}
      aria-current={active ? 'page' : undefined}
      onClick={(event) => {
        event.preventDefault()
        onSelect(item)
      }}
    >
      {item.label}
      {mobile && <span className="ks-mobile-chevron" aria-hidden="true">›</span>}
    </a>
  )
}

export function Navbar({
  page,
  products,
  categories,
  cartCount,
  wishlistCount,
  wishlistOnly,
  searchOpen,
  searchQuery,
  onNavigate,
  onSearchToggle,
  onSearchSubmit,
  onWishlistToggle,
  onCartOpen,
}: NavbarProps) {
  const catalogueLinks = getShopLinks(categories)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const openDropdown = (id: string) => {
    if (searchOpen) onSearchToggle()
    setExpandedId(id)
  }
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const menuToggle = useRef<HTMLButtonElement>(null)
  const [isScrolled, setIsScrolled] = useState(false)
  const header = useRef<HTMLElement>(null)

  // Keep focused and linked-to content below the sticky bar and its overhanging logo (WCAG 2.4.11).
  // index.css reads --ks-header-space as the page's scroll-padding-top.
  useEffect(() => {
    const bar = header.current
    if (!bar) return
    const root = document.documentElement
    const measure = () => {
      const box = bar.getBoundingClientRect()
      const logo = bar.querySelector('.ks-brand')?.getBoundingClientRect().bottom ?? 0
      root.style.setProperty('--ks-header-height', bar.offsetHeight + 'px')
      root.style.setProperty('--ks-header-space', Math.ceil((parseFloat(getComputedStyle(bar).top) || 0) + Math.max(box.bottom, logo) - box.top) + 8 + 'px')
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
      root.style.removeProperty('--ks-header-space')
      root.style.removeProperty('--ks-header-height')
    }
  }, [])

  useEffect(() => {
    const onScroll = () => setIsScrolled(window.scrollY > 10)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => setMobileMenuOpen(false), [page])

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1000px)')
    const onChange = () => {
      if (media.matches) setMobileMenuOpen(false)
    }
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    if (!mobileMenuOpen && !searchOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || (event.target instanceof Element && event.target.closest('dialog[open]'))) return
      if (mobileMenuOpen) {
        // The panel unmounts, so focus inside it would fall to the page body: return it to the toggle.
        if (insideMobilePanel(document.activeElement) || document.activeElement === document.body) menuToggle.current?.focus()
        setMobileMenuOpen(false)
      } else if (searchOpen) onSearchToggle()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [mobileMenuOpen, searchOpen, onSearchToggle])

  const navigate = (item: NavItem) => {
    setMobileMenuOpen(false)
    if (searchOpen) onSearchToggle()
    onNavigate(item.route, item.category)
  }

  const goHome = () => {
    setMobileMenuOpen(false)
    if (searchOpen) onSearchToggle()
    onNavigate('home')
  }

  const toggleSearch = () => {
    setMobileMenuOpen(false)
    onSearchToggle()
  }

  const toggleMenu = () => {
    if (searchOpen) onSearchToggle()
    setMobileMenuOpen((old) => !old)
  }

  const [accountPhoto, setAccountPhoto] = useState<string>()
  useEffect(() => {
    if (!firebaseSignInEnabled) return
    let pending: AbortController | undefined
    let expiryTimer: number | undefined
    function clearPhoto() {
      pending?.abort()
      window.clearTimeout(expiryTimer)
      setAccountPhoto(undefined)
      setSignedIn(false)
    }
    function refresh() {
      window.clearTimeout(expiryTimer)
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      fetch('/api/v1/auth/me', { cache: 'no-store', signal: controller.signal })
        .then(async response => response.ok ? (await response.json()).data : undefined)
        .then(session => {
          if (controller.signal.aborted) return
          setAccountPhoto(session?.photoUrl)
          // null is a guest; undefined is no answer (the server is busy or down).
          setSignedIn(session === undefined ? undefined : Boolean(session))
          const deadline = Date.parse(session?.idleExpiresAt ?? session?.expiresAt)
          if (session?.photoUrl && Number.isFinite(deadline)) {
            expiryTimer = window.setTimeout(refresh, sessionTimerDelay(deadline))
          }
        }).catch(() => { if (!controller.signal.aborted) setAccountPhoto(undefined) })
    }
    refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('sks-account-verified', refresh)
    window.addEventListener('sks-session-ended', clearPhoto)
    return () => {
      pending?.abort()
      window.clearTimeout(expiryTimer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('sks-account-verified', refresh)
      window.removeEventListener('sks-session-ended', clearPhoto)
    }
  }, [])
  const accountIcon = (
    <a className="ks-icon-button ks-account-icon" href="/account" title="Your account" data-clarity-mask="True"
      aria-label="Your account" aria-current={page === 'account' ? 'page' : undefined}
      onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        navigate(ACCOUNT_ITEM)
      }}>
      <AdminAvatar photoUrl={accountPhoto} size={28}><UserRound size={21} aria-hidden="true" /></AdminAvatar>
    </a>
  )

  return (
    <header ref={header} className={`ks-header${isScrolled ? ' is-scrolled' : ''}${page === 'our-story' ? ' ks-header--over-footage' : ''}`}>
     

      <div className="ks-nav-outer">
        <div className="ks-nav-frame">
          {/* Gold corner flourishes and logo-side ornaments are decorative. */}
          <span className="ks-corner ks-corner--tl" aria-hidden="true">❦</span>
          <span className="ks-corner ks-corner--tr" aria-hidden="true">❦</span>
          <span className="ks-corner ks-corner--bl" aria-hidden="true">❦</span>
          <span className="ks-corner ks-corner--br" aria-hidden="true">❦</span>
          <span className="ks-logo-divider ks-logo-divider--left" aria-hidden="true" />
          <span className="ks-logo-divider ks-logo-divider--right" aria-hidden="true" />

          <div className="ks-nav-grid">
            <div className="ks-nav-left">
              <button
                type="button"
                ref={menuToggle}
                className="ks-icon-button ks-menu-toggle"
                aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
                aria-expanded={mobileMenuOpen}
                aria-controls="ks-mobile-navigation"
                onClick={toggleMenu}
              >
                {mobileMenuOpen ? <X size={24} /> : <Menu size={24} />}
              </button>

              {accountIcon}

              <nav className="ks-desktop-links ks-desktop-links--left" aria-label="Primary navigation">
                {LEFT_ITEMS.map((item) => (
                  <NavLink
                    key={item.route}
                    item={item}
                    catalogueLinks={catalogueLinks}
                    active={item.route === page || (item.route === 'contact' && contactLinks.some(link => link.route === page))}
                    expandedId={expandedId}
                    onDropdownOpen={openDropdown}
                    onSelect={navigate}
                  />
                ))}
              </nav>
            </div>

            <div className="ks-center-gap" aria-hidden="true" />

            <div className="ks-nav-right">
              <div className="ks-actions" aria-label="Shopping tools">
                {accountIcon}
                <button
                  type="button"
                  className={`ks-icon-button${searchOpen ? ' is-active' : ''}`}
                  aria-label={searchOpen ? 'Close search' : 'Search products'}
                  aria-expanded={searchOpen}
                  aria-controls="ks-search-panel"
                  onClick={toggleSearch}
                >
                  {searchOpen ? <X size={21} /> : <Search size={21} />}
                </button>

                <button
                  type="button"
                  className={`ks-icon-button${wishlistOnly ? ' is-active' : ''}`}
                  aria-label={wishlistOnly ? 'Show all products' : `Show wishlist (${wishlistCount} items)`}
                  aria-pressed={wishlistOnly}
                  onClick={() => {
                    setMobileMenuOpen(false)
                    onWishlistToggle()
                  }}
                >
                  <Heart size={21} fill={wishlistOnly ? 'currentColor' : 'none'} aria-hidden="true" />
                  <CountBadge count={wishlistCount} />
                </button>

                <button
                  type="button"
                  className="ks-icon-button"
                  aria-label={`Open cart (${cartCount} items)`}
                  onClick={() => {
                    setMobileMenuOpen(false)
                    onCartOpen()
                  }}
                >
                  <ShoppingBag size={21} aria-hidden="true" />
                  <CountBadge count={cartCount} />
                </button>
              </div>
            </div>
          </div>

          {/* This element is positioned *above and below* the framed navbar. */}
          <BrandMark onNavigate={goHome} />
        </div>
      </div>

      {/* Reserve a little room so the badge does not cover the next section. */}
      <div className="ks-logo-overhang" aria-hidden="true" />

      {mobileMenuOpen && (
        <>
          <button
            type="button"
            className="ks-mobile-backdrop"
            aria-label="Close navigation menu"
            // A pointer target only: keyboard users close the menu with the toggle or Escape.
            tabIndex={-1}
            onClick={() => setMobileMenuOpen(false)}
          />
          <nav className="ks-mobile-panel" id="ks-mobile-navigation" aria-label="Mobile navigation">
            <div className="ks-mobile-heading">Explore Our Collections</div>
            {LEFT_ITEMS.map((item) => (
              <NavLink
                key={item.route}
                item={item}
                catalogueLinks={catalogueLinks}
                active={item.route === page || (item.route === 'contact' && contactLinks.some(link => link.route === page))}
                mobile
                expandedId={expandedId}
                onDropdownOpen={openDropdown}
                onSelect={navigate}
              />
            ))}
            <p className="ks-mobile-signoff">Made with tradition, shared with love.</p>
          </nav>
        </>
      )}

      {searchOpen && (
        <div className="ks-search-panel" id="ks-search-panel">
          <ProductSearch header products={products} enquiries={enquirySweets} initialQuery={searchQuery} label="Search sweets"
            onSearch={onSearchSubmit} onNavigate={onNavigate} />
        </div>
      )}
    </header>
  )
}

export default Navbar
