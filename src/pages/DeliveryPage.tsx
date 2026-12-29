import { Link } from 'react-router-dom'
import './InfoPage.css'
import { deliveryPage } from '../../shared/deliveryPage'
import StoreLoading from '../components/StoreLoading'
import { storePhone, storePhoneHref } from '../data/storeContact'
import { ProductGrid, type ProductGridProps } from './ProductPage'

// products: the live catalogue, empty until it arrives, so no bundled price is ever shown here.
export function DeliveryPage({ status, ...grid }: ProductGridProps & { status: 'loading' | 'ready' | 'failed' }) {
  const waiting = status === 'loading' && grid.products.length === 0
  return (
    <article className="ks-info ks-delivery" id="module-content">
      <header className="ks-info-head"><h1>{deliveryPage.heading}</h1></header>
      <p>{deliveryPage.description}</p>
      <p lang="ta">{deliveryPage.tamil}</p>
      <section className={'ks-delivery-sweets' + (waiting ? ' is-loading' : '')}>
        <h2>What we send</h2>
        {grid.products.length > 0 ? <div className="shop-listing"><ProductGrid {...grid} /></div>
          : waiting ? <StoreLoading inline />
          : status === 'failed' && <p>The sweets could not be loaded just now.</p>}
        <p><Link to="/shop-all">Shop all sweets</Link></p>
      </section>
      <section>
        <h2>How to order</h2>
        <p>{deliveryPage.order}</p>
        <p className="ks-info-actions">
          <a className="button button-primary" href={storePhoneHref}>Call {storePhone}</a>
          <Link className="button button-outline" to="/contact">Contact the shop</Link>
        </p>
      </section>
      <section>
        <h2>Delivery cost and time</h2>
        <p>{deliveryPage.cost}</p>
        <p>{deliveryPage.time}</p>
        <p>{deliveryPage.cities}</p>
      </section>
      {deliveryPage.questions.map(([question, answer]) => <section key={question}><h2>{question}</h2><p>{answer}</p></section>)}
    </article>
  )
}
