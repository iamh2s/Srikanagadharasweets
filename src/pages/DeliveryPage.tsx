import { Link } from 'react-router-dom'
import './InfoPage.css'
import { deliveryPage } from '../../shared/deliveryPage'
import { storePhone, storePhoneHref } from '../data/storeContact'

export function DeliveryPage() {
  return (
    <article className="ks-info ks-delivery" id="module-content">
      <header className="ks-info-head"><h1>{deliveryPage.heading}</h1></header>
      <p>{deliveryPage.description}</p>
      <p className="ks-info-actions"><Link className="button button-primary" to="/shop-all">Shop more sweets</Link></p>
      <section>
        <h2>How to order and pay</h2>
        <p>{deliveryPage.order}</p>
        <p className="ks-info-actions">
          <a className="button button-primary" href={storePhoneHref}>Call {storePhone}</a>
          <Link className="button button-outline" to="/contact">Contact the shop</Link>
        </p>
      </section>
      <section>
        <h2>Delivery</h2>
        <p>{deliveryPage.delivery}</p>
        <p>{deliveryPage.time}</p>
        <p>{deliveryPage.cities}</p>
        <p className="ks-info-actions"><Link className="button button-outline" to="/shipping">Delivery details</Link></p>
      </section>
      {deliveryPage.questions.map(([question, answer]) => <section key={question}><h2>{question}</h2><p>{answer}</p></section>)}
    </article>
  )
}
