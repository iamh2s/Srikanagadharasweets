import { Link } from 'react-router-dom'
import { BrandMark } from './Navbar'
import { contactLinks, legalLine, storeAddress, storeContactEmail, storeEmail, storeEmailLink, storePhone, storePhoneHref } from '../data/storeContact'

type SiteFooterProps = {
  onNavigate: (path: string) => void
}

export function SiteFooter({ onNavigate }: SiteFooterProps) {
  const navigate = (event: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    event.preventDefault()
    onNavigate(path)
  }

  return (
    <footer className="site-footer" id="footer">
      {/* Never the text under a Google result. The attribute counts on div, span and section only, not on footer. */}
      <div data-nosnippet="">
      <div className="footer-main">
        <div className="footer-brand">
          <BrandMark light onNavigate={() => onNavigate('home')} />
          <p>A little sweetness for the moments that bring us together. Rooted in tradition, made for sharing.</p>
        </div>
        <div className="footer-links">
          <h3>Explore</h3>
          <a href="/shop-all" onClick={(event) => navigate(event, 'shop-all')}>Shop all</a>
          <a href="/sweets" onClick={(event) => navigate(event, 'sweets')}>Sweets</a>
          <a href="/gift-boxes" onClick={(event) => navigate(event, 'gift-boxes')}>Gift boxes</a>
          <Link to="/special-offers">Special offers</Link>
          <Link to="/festival-preorders">Festival pre-orders</Link>
          <Link to="/bulk-enquiry">Bulk and corporate orders</Link>
          <Link to="/tamil-nadu-sweets-delivery">Delivery all over India</Link>
        </div>
        <div className="footer-links">
          <h3>Here to help</h3>
          {contactLinks.map(link => <Link key={link.href} to={link.href}>{link.label}</Link>)}
        </div>
        <div className="footer-contact">
          <h3>Say hello</h3>
          <Link to="/contact">Business address: {storeAddress}</Link>
          <a href={storePhoneHref}>Call {storePhone}</a>
          <a href="/contact" onClick={(event) => navigate(event, 'contact')}>Open the contact page</a>
          <a href={`mailto:${storeEmail}`}>{storeEmail}</a>
          {storeContactEmail !== storeEmail && <a href={storeEmailLink('Store inquiry')}>{storeContactEmail}</a>}
        </div>
      </div>
      <p className="footer-legal">{legalLine}</p>
      <div className="footer-bottom">
        <span>© {new Date().getFullYear()} Sri Kanagadhara Sweets. Made with a little sweetness.</span>
        <div><button type="button" onClick={() => window.dispatchEvent(new Event('sks-cookie-settings'))}>Cookie settings</button><Link to="/privacy">Privacy</Link><Link to="/cookies">Cookies</Link><Link to="/terms">Terms</Link><button type="button" onClick={() => window.scrollTo({top:0})}>Back to top ↑</button></div>
      </div>
      </div>
    </footer>
  )
}
