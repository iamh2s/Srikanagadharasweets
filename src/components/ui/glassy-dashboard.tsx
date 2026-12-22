import { adminPath } from '../../data/adminRoute'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Ellipsis, ExternalLink, Flower2, LogOut, Search, X, type LucideIcon } from 'lucide-react'
import { Link } from 'react-router-dom'
import { gsap } from 'gsap'
import { useGSAP } from '@gsap/react'
import AdminAvatar from '../AdminAvatar'
import '@fontsource-variable/manrope'
import './glassy-dashboard.css'

gsap.registerPlugin(useGSAP)

// A badge counts what waits on that page; its label names it for screen readers.
type Route = { name: string; path: string; icon: LucideIcon; badge?: { count: number; label: string } }

// The pages shown in the pill menu (and, minus Analytics, in the phone bar); everything else is under More.
const menuPaths = [adminPath, adminPath + '/orders', adminPath + '/products', adminPath + '/inquiries', adminPath + '/analytics']
// The "More" list, in groups; a page not named here still shows, in "Other".
const groups: { title: string; pages: string[] }[] = [
  { title: 'Shop', pages: ['Overview', 'Order history', 'Products', 'Categories', 'Offers', 'Coupons'] },
  { title: 'Customers and money', pages: ['Enquiries', 'Payment review', 'Delete customer data'] },
  { title: 'Reports', pages: ['Analytics', 'Audit log'] },
  { title: 'Administrators', pages: ['Super Admin Management', 'Database'] },
]

export function GlassySurface({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={'gd-app ' + className}>
    {children}
  </div>
}

const greeting = () => {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata' }).format(new Date()))
  return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'
}

export default function GlassyDashboard({ children, routes, currentPath, title, onSignOut, busy, photoUrl, workspaceLabel }: {
  children: ReactNode; routes: Route[]; currentPath: string; title: string
  onSignOut: () => void; busy: boolean; photoUrl?: string; workspaceLabel: string
}) {
  const [query, setQuery] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const workspace = useRef<HTMLElement>(null)
  const menuTitle = useId()
  const inPills = routes.filter(route => menuPaths.includes(route.path))
  const shortcuts = inPills.filter(route => route.path !== adminPath + '/analytics')
  const hiddenBadge = routes.filter(route => !menuPaths.includes(route.path)).reduce((sum, route) => sum + (route.badge?.count ?? 0), 0)
  const moreIsCurrent = !routes.some(route => menuPaths.includes(route.path) && route.path === currentPath)
  const needle = query.trim().toLowerCase()
  const menuMatches = routes.filter(route => route.name.toLowerCase().includes(needle))
  const grouped = [...groups.map(group => ({ title: group.title, routes: menuMatches.filter(route => group.pages.includes(route.name)) })),
    { title: 'Other', routes: menuMatches.filter(route => !groups.some(group => group.pages.includes(route.name))) }].filter(group => group.routes.length)

  useGSAP(() => {
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      gsap.from('.gd-page-heading', { y: 7, opacity: 0, duration: .23, ease: 'power2.out', clearProps: 'transform,opacity' })
    }
  }, { scope: workspace, dependencies: [currentPath], revertOnUpdate: true })

  function openNavigation() {
    if (!dialog.current || dialog.current.open) return
    setQuery('')
    dialog.current.showModal()
    search.current?.focus()
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        openNavigation()
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])

  function navLink({ name, path, icon: Icon, badge }: Route) {
    return <Link key={path} to={path} aria-current={path === currentPath ? 'page' : undefined}
      onClick={() => dialog.current?.close()} title={name}>
      <Icon size={18} aria-hidden="true" /><span>{name}</span>
      {badge && badge.count > 0 && <span className="gd-badge"><span aria-hidden="true">{badge.count}</span><span className="sr-only">, {badge.count} {badge.label}</span></span>}
    </Link>
  }
  const moreButton = <button type="button" onClick={openNavigation} aria-label={hiddenBadge ? `More admin pages, ${hiddenBadge} waiting` : 'More admin pages'}
    data-current={moreIsCurrent || undefined}><Ellipsis size={18} aria-hidden="true" /><span>More</span>
    {hiddenBadge > 0 && <span className="gd-badge" aria-hidden="true">{hiddenBadge}</span>}</button>

  return <GlassySurface className="ks-admin">
    <div className="gd-surround">
      <header className="gd-top">
        <Link to={adminPath} className="gd-brand">
          <span className="gd-logo"><AdminAvatar photoUrl={photoUrl} size={44}><Flower2 size={22} aria-hidden="true" /></AdminAvatar></span>
          <span><strong>Kanagadhara</strong><small>Store administration</small></span>
        </Link>
        <nav className="gd-pills" aria-label="Admin pages">{inPills.map(route => navLink(route))}{moreButton}</nav>
        <div className="gd-top-actions">
          <button type="button" className="gd-command" onClick={openNavigation}>
            <Search size={17} aria-hidden="true" /><span>Find an admin page</span><kbd>Ctrl K</kbd>
          </button>
          <Link className="gd-icon gd-desktop-action" to="/" aria-label="Visit storefront" title="Visit storefront"><ExternalLink size={18} /></Link>
          <button type="button" className="gd-icon gd-desktop-action" onClick={onSignOut} disabled={busy} aria-label="Sign out" title="Sign out"><LogOut size={18} /></button>
        </div>
      </header>
      <div className="gd-stage">
        <main className="ks-admin-main" ref={workspace}>
          <header className="ks-admin-heading gd-page-heading">
            <div>{currentPath === adminPath && <p className="gd-greeting">{greeting()}</p>}<h1>{title}</h1></div>
            <span className="ks-admin-tag">{workspaceLabel}</span>
          </header>
          {children}
        </main>
      </div>
      <nav className="gd-bottom-dock" aria-label="Quick admin navigation">
        {shortcuts.map(route => navLink(route))}
        {moreButton}
      </nav>
    </div>
    <dialog ref={dialog} className="gd-menu" aria-labelledby={menuTitle} onClick={event => { if (event.target === event.currentTarget) dialog.current?.close() }}>
      <div className="gd-menu-inner">
        <header><h2 id={menuTitle}>Admin pages</h2><button type="button" className="gd-icon" aria-label="Close navigation" onClick={() => dialog.current?.close()}><X size={18} /></button></header>
        <label>Find a page<input className="ks-control" name="admin-page-search" ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
        <nav aria-label="All admin pages">{grouped.map(group => <section className="gd-menu-group" key={group.title} aria-label={group.title}>
          <h3>{group.title}</h3><div className="gd-menu-list">{group.routes.map(route => navLink(route))}</div>
        </section>)}</nav>
        {!menuMatches.length && <p role="status">No pages match your search.</p>}
        <footer>
          <Link className="ks-admin-edit" to="/" onClick={() => dialog.current?.close()}><ExternalLink size={16} /> Visit storefront</Link>
          <button type="button" className="ks-admin-edit" disabled={busy} onClick={onSignOut}><LogOut size={16} /> {busy ? 'Signing out…' : 'Sign out'}</button>
        </footer>
      </div>
    </dialog>
  </GlassySurface>
}
