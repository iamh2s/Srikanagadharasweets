import { Link } from 'react-router-dom'
import './InfoPage.css'
import { deliveryPage, packPrice } from '../../shared/deliveryPage'
import { isSoldOut, productSlug } from '../data/catalogClient'
import { storePhone, storePhoneHref } from '../data/storeContact'
import type { Product, Weight } from './ModulePages'

// products: the live catalogue, empty until it arrives, so no bundled price is ever shown here.
export function DeliveryPage({ products }: { products: Product[] }) {
  return (
    <article className="ks-info ks-delivery" id="module-content">
      <header className="ks-info-head"><h1>{deliveryPage.heading}</h1></header>
      <p>{deliveryPage.description}</p>
      <section>
        <h2>How to order</h2>
        <p>{deliveryPage.order}</p>
        <p className="ks-info-actions"><a href={storePhoneHref}>Call {storePhone}</a><Link to="/contact">Contact the shop</Link></p>
      </section>
      <section>
        <h2>What we send</h2>
        {products.length > 0 && <ul>{products.map(product => <li key={product.id}>
          <Link to={'/products/' + productSlug(product)}>{product.name}</Link>{' — '}
          {(Object.entries(product.prices) as [Weight, number][])
            .map(([weight, price]) => packPrice(weight, price) + (isSoldOut(product, weight) ? ' (sold out)' : '')).join(' · ')}
        </li>)}</ul>}
        <p className="ks-info-actions"><Link to="/shop-all">Shop all sweets</Link></p>
      </section>
      <section>
        <h2>Delivery cost and time</h2>
        <p>{deliveryPage.cost}</p>
        <p>{deliveryPage.time}</p>
        <p>{deliveryPage.cities}</p>
      </section>
      {deliveryPage.questions.map(([question, answer]) => <section key={question}><h2>{question}</h2><p>{answer}</p></section>)}
      <section><p lang="ta">{deliveryPage.tamil}</p></section>
    </article>
  )
}
