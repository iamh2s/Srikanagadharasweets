import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ArrowDownRight, ArrowRight, ArrowUpRight, CircleCheck } from 'lucide-react'
import { adminPath } from '../data/adminRoute'
import { StockPill } from '../components/ProductStock'
import { adminOrderLabel, type AdminOrderMetaOrder } from './AdminOrderStage'
import { useReport, type Report } from './AdminReporting'
import { RevenueChart, TestSalesNote, lastDays, money, type Day } from './AdminRevenueChart'
import './AdminHome.css'

// The Store overview: real numbers only. Sales come from /api/v1/admin/analytics; when they are missing the cards say so and show no figure.
export type HomeOrder = AdminOrderMetaOrder & {
  amountPaise: number; createdAt: string
  quote: { lines: { name: string; quantity: number }[]; customer?: { recipient: string } } | null
}
export type HomeProduct = { id: number; name: string; stockLeftGrams?: number | null; inStock?: boolean }
type Load = 'loading' | 'ready' | 'failed'

const orderTime = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true })

/** Up or down against the period before; shown only when that period had orders to compare with. */
function Change({ now, before, orders }: { now: number; before?: number; orders?: number }) {
  if (!before || before <= 0 || !orders) return null
  const percent = Math.round(Math.abs(now - before) / before * 100)
  const up = now >= before
  const Arrow = up ? ArrowUpRight : ArrowDownRight
  return <span className="ah-delta"><span className="ah-change" data-direction={up ? 'up' : 'down'}><Arrow size={14} aria-hidden="true" />
    <span aria-hidden="true">{percent}%</span><span className="sr-only">{up ? 'Up' : 'Down'} {percent}%</span></span><span className="ah-vs">vs 30 days before</span></span>
}

function Bars({ days }: { days: Day[] }) {
  const peak = Math.max(1, ...days.map(day => day.paise))
  return <span className="ah-mini-bars" aria-hidden="true">{days.map(day => <i key={day.key} style={{ blockSize: `${Math.max(8, day.paise / peak * 100)}%` }} />)}</span>
}

function Line({ days }: { days: Day[] }) {
  const peak = Math.max(1, ...days.map(day => day.orders))
  const points = days.map((day, index) => `${(index / Math.max(1, days.length - 1) * 100).toFixed(1)},${(26 - day.orders / peak * 22).toFixed(1)}`).join(' ')
  return <svg className="ah-mini-line" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true" focusable="false">
    <polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
  </svg>
}

type Shade = 'black' | 'white' | 'grey' | 'stone'
function Figure({ shade, label, children, tag, graphic, to, more }: { shade: Shade; label: string; children: ReactNode; tag?: ReactNode; graphic?: ReactNode; to: string; more: string }) {
  return <li className="ah-card ah-figure" data-shade={shade}>
    <span className="ah-label">{label}</span>
    <strong className="ah-number">{children}</strong>
    {tag}
    {graphic}
    <Link className="ah-more" to={adminPath + to}>{more} <ArrowRight size={14} aria-hidden="true" /></Link>
  </li>
}

function Need({ count, text, to }: { count: number; text: string; to: string }) {
  return <li><Link to={adminPath + to}><strong>{count}</strong><span>{text}</span><ArrowRight size={16} aria-hidden="true" /></Link></li>
}

export default function AdminHome({ orders, orderStatus, inquiries, inquiryStatus, counts, products, persistent, notice, checkoutTest }: {
  orders: HomeOrder[]; orderStatus: Load; inquiries: { status: string }[]; inquiryStatus: Load
  counts: { waiting: number; toRefund: number } | null; products: HomeProduct[] | null; persistent: boolean; notice?: ReactNode; checkoutTest?: boolean
}) {
  const { data: report, retry } = useReport<Report>('analytics?days=30&rank=units')
  // A phone has room for seven bars big enough to touch, not thirty.
  const [span, setSpan] = useState<7 | 30>(() => typeof window !== 'undefined' && window.innerWidth < 600 ? 7 : 30)
  const sales = report?.sales ?? null
  const days30 = sales ? lastDays(30, sales.trend) : null
  const days = days30 ? days30.slice(-span) : null
  const openEnquiries = inquiryStatus === 'ready' ? inquiries.filter(item => item.status !== 'Resolved').length : report?.openEnquiries
  const newMessages = inquiryStatus === 'ready' ? inquiries.filter(item => item.status === 'New').length : null
  const toDispatch = report?.waiting?.toDispatch ?? null
  const askCharge = report?.waiting?.deliveryCharge ?? counts?.waiting ?? null
  const low = products?.filter(item => item.stockLeftGrams != null || item.inStock === false) ?? null
  const needs = [
    { count: toDispatch, text: 'orders to pack and send', to: '/orders' },
    { count: askCharge, text: 'delivery charges to ask', to: '/orders' },
    { count: counts?.toRefund ?? null, text: 'payments to refund', to: '/payments' },
    { count: newMessages, text: 'new messages', to: '/inquiries' },
    { count: low ? low.length : null, text: 'sweets out of stock or limited', to: '/products' },
  ]
  const known = needs.filter(item => item.count !== null)
  const open = known.filter(item => item.count! > 0)
  const top = sales?.products.slice(0, 5) ?? []
  const topMax = Math.max(1, ...top.map(item => item.count))
  const missing = report === undefined ? 'Loading…' : 'Not available'

  return <div className="ah">
    {report?.salesAreTest && checkoutTest && <TestSalesNote><Link to={adminPath + '/orders'}>View orders <ArrowRight size={14} aria-hidden="true" /></Link></TestSalesNote>}
    <ul className="ah-figures" aria-label="The last 30 days">
      <Figure shade="black" label="Paid orders, last 30 days" to="/orders" more="See orders" graphic={days30 && <Bars days={days30} />}
        tag={sales && <Change now={sales.revenuePaise} before={report?.previous?.revenuePaise} orders={report?.previous?.orderCount} />}>
        {sales ? money(sales.revenuePaise) : <span className="ah-none">{missing}</span>}
      </Figure>
      <Figure shade="white" label="Orders" to="/orders" more="See orders" graphic={days30 && <Line days={days30} />}
        tag={sales && <Change now={sales.orderCount} before={report?.previous?.orderCount} orders={report?.previous?.orderCount} />}>
        {sales ? sales.orderCount : <span className="ah-none">{missing}</span>}
      </Figure>
      <Figure shade="grey" label="Average order" to="/analytics" more="See analytics">
        {sales && sales.orderCount ? money(sales.averagePaise) : <span className="ah-none">{sales ? 'No orders yet' : missing}</span>}
      </Figure>
      <Figure shade="stone" label="Open enquiries" to="/inquiries" more="See enquiries">
        {openEnquiries ?? <span className="ah-none">{inquiryStatus === 'failed' ? 'Not available' : 'Loading…'}</span>}
      </Figure>
    </ul>
    {(!checkoutTest || report === null || (report && !report.salesAreTest)) && notice}
    {report === null && <p className="ah-retry" role="status">Sales could not be loaded. <button type="button" className="ks-admin-edit" onClick={retry}>Retry analytics</button></p>}

    <div className="ah-grid">
      <section className="ah-card ah-needs" data-shade="black" aria-labelledby="ah-needs-title">
        <h2 id="ah-needs-title">Needs you now</h2>
        {!known.length ? <p role="status">Checking what is waiting…</p> : open.length ? <ul>{open.map(item => <Need key={item.text} count={item.count!} text={item.text} to={item.to} />)}</ul>
          : <p className="ah-done" role="status"><CircleCheck size={22} aria-hidden="true" /><span><b>All done.</b> Nothing is waiting for you.</span></p>}
      </section>
      <section className="ah-card ah-revenue" aria-labelledby="ah-revenue-title">
        <div className="ah-card-head">
          <h2 id="ah-revenue-title">Revenue by day</h2>
          <div className="ah-switch" role="group" aria-label="Chart period">
            {([7, 30] as const).map(value => <button key={value} type="button" aria-pressed={span === value} onClick={() => setSpan(value)}>{value} days</button>)}
          </div>
        </div>
        {days ? <RevenueChart key={span} days={days} />
          : <p className="ah-empty" role="status">{report === undefined ? 'Loading sales…' : persistent ? 'Sales totals appear when payments can be verified.' : 'Sales are not available yet.'}</p>}
      </section>
    </div>

    <div className="ah-grid ah-grid-lists">
      <section className="ah-card" aria-labelledby="ah-orders-title">
        <div className="ah-card-head"><h2 id="ah-orders-title">Newest orders</h2><Link to={adminPath + '/orders'}>All orders <ArrowRight size={14} aria-hidden="true" /></Link></div>
        {orderStatus === 'loading' && <p className="ah-empty" role="status">Loading orders…</p>}
        {orderStatus === 'failed' && <p className="ah-empty" role="status">Orders could not be loaded.</p>}
        {orderStatus === 'ready' && !orders.length && <p className="ah-empty">No orders yet.</p>}
        {orderStatus === 'ready' && orders.length > 0 && <ul className="ah-orders">{orders.slice(0, 5).map(order => {
          const name = order.quote?.customer?.recipient ?? order.account?.name ?? 'Customer'
          const lines = order.quote?.lines ?? []
          const sweets = lines.length ? lines.slice(0, 2).map(line => `${line.name} × ${line.quantity}`).join(', ') + (lines.length > 2 ? ` +${lines.length - 2} more` : '') : 'Sweets not listed'
          return <li key={order.reference}><Link to={adminPath + '/orders'}>
            <span className="ah-tile" aria-hidden="true">{name.trim().charAt(0).toUpperCase() || '#'}</span>
            <span className="ah-order-text"><b>{name}</b><small>{sweets}</small></span>
            <span className="ah-order-side"><b>{money(order.amountPaise)}</b><small>{orderTime.format(new Date(order.createdAt))}</small></span>
            <span className="ks-admin-pill">{adminOrderLabel(order)}</span>
          </Link></li>
        })}</ul>}
      </section>
      <section className="ah-card" aria-labelledby="ah-top-title">
        <div className="ah-card-head"><h2 id="ah-top-title">Top sweets</h2><Link to={adminPath + '/analytics'}>Analytics <ArrowRight size={14} aria-hidden="true" /></Link></div>
        {top.length ? <ul className="ah-top">{top.map(item => <li key={item.id}>
          <span>{item.label}</span><b>{item.count} sold</b>
          <i aria-hidden="true"><em style={{ inlineSize: `${item.count / topMax * 100}%` }} /></i>
        </li>)}</ul> : <p className="ah-empty">{sales ? 'No sweets sold in the last 30 days.' : 'Sales are not available yet.'}</p>}
      </section>
      <section className="ah-card" aria-labelledby="ah-low-title">
        <div className="ah-card-head"><h2 id="ah-low-title">Sweets running low</h2><Link to={adminPath + '/products'}>Products <ArrowRight size={14} aria-hidden="true" /></Link></div>
        {low === null ? <p className="ah-empty" role="status">Loading sweets…</p> : low.length ? <ul className="ah-low">{low.slice(0, 6).map(item => <li key={item.id}>
          <span>{item.name}</span><StockPill left={item.stockLeftGrams ?? 0} />
        </li>)}</ul> : <p className="ah-empty">Every sweet is always available.</p>}
      </section>
    </div>
  </div>
}
