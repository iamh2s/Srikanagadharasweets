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

export function GlassySurface({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={'gd-app ' + className}>
    {children}
  </div>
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
  const shortcuts = routes.filter(route => [adminPath, adminPath + '/orders', adminPath + '/products', adminPath + '/inquiries'].includes(route.path))
  const menuMatches = routes.filter(route => route.name.toLowerCase().includes(query.trim().toLowerCase()))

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

  return <GlassySurface className="ks-admin">
    <div className="gd-surround">
      <header className="gd-top">
        <Link to={adminPath} className="gd-brand">
          <span className="gd-logo"><AdminAvatar photoUrl={photoUrl} size={36}><Flower2 size={20} aria-hidden="true" /></AdminAvatar></span>
          <span><strong>Kanagadhara</strong><small>Store administration</small></span>
        </Link>
        <button type="button" className="gd-command" onClick={openNavigation}>
          <Search size={17} aria-hidden="true" /><span>Find an admin page</span><kbd>Ctrl K</kbd>
        </button>
        <div className="gd-top-actions">
          <Link className="gd-icon gd-desktop-action" to="/" aria-label="Visit storefront" title="Visit storefront"><ExternalLink size={18} /></Link>
          <button type="button" className="gd-icon gd-desktop-action" onClick={onSignOut} disabled={busy} aria-label="Sign out" title="Sign out"><LogOut size={18} /></button>
        </div>
      </header>
      <div className="gd-stage">
        <nav className="gd-dock gd-side-dock" aria-label="Admin pages">{routes.map(navLink)}</nav>
        <main className="ks-admin-main" ref={workspace}>
          <header className="ks-admin-heading gd-page-heading"><h1>{title}</h1><span className="ks-admin-tag">{workspaceLabel}</span></header>
          {children}
        </main>
      </div>
      <nav className="gd-dock gd-bottom-dock" aria-label="Quick admin navigation">
        {shortcuts.map(navLink)}
        <button type="button" onClick={openNavigation} aria-label="More admin pages"
          data-current={!shortcuts.some(route => route.path === currentPath) || undefined}><Ellipsis size={18} /><span>More</span></button>
      </nav>
    </div>
    <dialog ref={dialog} className="gd-menu" aria-labelledby={menuTitle} onClick={event => { if (event.target === event.currentTarget) dialog.current?.close() }}>
      <div className="gd-menu-inner">
        <header><h2 id={menuTitle}>Admin pages</h2><button type="button" className="gd-icon" aria-label="Close navigation" onClick={() => dialog.current?.close()}><X size={18} /></button></header>
        <label>Find a page<input className="ks-control" name="admin-page-search" ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
        <nav aria-label="All admin pages">{menuMatches.map(navLink)}</nav>
        {!menuMatches.length && <p role="status">No pages match your search.</p>}
        <footer>
          <Link className="ks-admin-edit" to="/" onClick={() => dialog.current?.close()}><ExternalLink size={16} /> Visit storefront</Link>
          <button type="button" className="ks-admin-edit" disabled={busy} onClick={onSignOut}><LogOut size={16} /> {busy ? 'Signing out…' : 'Sign out'}</button>
        </footer>
      </div>
    </dialog>
  </GlassySurface>
}
