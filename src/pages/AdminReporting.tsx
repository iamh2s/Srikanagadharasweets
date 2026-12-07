import { useEffect, useState } from 'react'

type Sales = {
  revenuePaise: number; deliveryPaise: number; orderCount: number; averagePaise: number
  trend: { day: string; paise: number; orders: number }[]
  products: { id: string; label: string; count: number; paise: number }[]
  cities: { label: string; count: number }[]
}
type Report = { sales: Sales | null; activeProducts?: number; archivedProducts?: number; openEnquiries?: number; activeOffers?: number;
  orderStatuses?: { label: string; count: number }[]; inquiryTopics: { label: string; count: number }[] }
type Audit = { events: { id: string; occurredAt: string; actor: string; action: string; reference: string | null; detail: string | null }[]; nextOffset: number | null }
const periods = [7, 30, 90, 365]
const actions = ['Signed in', 'Signed out', 'Sessions revoked', 'Product created', 'Product edited', 'Product archived', 'Bestseller changed', 'Stock status changed',
  'Order archived', 'Enquiry archived', 'Enquiry status saved', 'Product restored', 'Category edited', 'Offer created', 'Offer edited', 'Offer archived', 'Inventory edited', 'Inventory removed', 'Category created', 'Enquiry created', 'Enquiry edited', 'Order restored', 'Enquiry restored', 'Order note saved']
const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })
const money = (paise: number) => rupees.format(paise / 100)

function useReport<T>(path: string) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ path: string; data: T | null }>()
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/v1/admin/' + path, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) throw Error('Report unavailable')
      const { data }: { data: T } = await response.json()
      if (!controller.signal.aborted) setResult({ path, data })
    }).catch(() => { if (!controller.signal.aborted) { console.error('Admin report could not be loaded.', path.split('?')[0]); setResult({ path, data: null }) } })
    return () => controller.abort()
  }, [path, attempt])
  return { data: result?.path === path ? result.data : undefined, retry() { setResult(undefined); setAttempt(value => value + 1) } }
}

function Period({ days, setDays }: { days: number; setDays: (days: number) => void }) {
  return <label>Period<select className="ks-control" name="report-period" value={days} onChange={event => setDays(Number(event.target.value))}>
    {periods.map(period => <option key={period} value={period}>Last {period} days</option>)}
  </select></label>
}

export function AdminAnalytics({ overview = false, persistent = false }: { overview?: boolean; persistent?: boolean }) {
  const [days, setDays] = useState(30)
  const [rank, setRank] = useState('units')
  const { data: report, retry } = useReport<Report>('analytics?days=' + days + '&rank=' + rank)
  const sales = report?.sales
  const peak = Math.max(1, ...(sales?.trend.map(entry => entry.paise) ?? []))
  return <section className="ks-admin-panel ks-admin-report">
    <div className="ks-admin-panel-title"><h2>{persistent ? 'Store activity' : overview ? 'Revenue · Last 30 days' : 'Revenue and demand'}</h2></div>
    {!overview && <div className="ks-admin-tools"><Period days={days} setDays={setDays} />
      <label>Rank products by<select className="ks-control" name="report-ranking" value={rank} onChange={event => setRank(event.target.value)}>
        <option value="units">Units sold</option><option value="revenue">Item revenue</option>
      </select></label>
    </div>}
    <p>{persistent ? 'Sales totals appear only when live payments can be verified.' : 'Verified Razorpay test payments in INR. Totals include delivery fees and archived orders, grouped by order date in IST.'}</p>
    {persistent && report && <dl className="ks-admin-report-metrics">
      <div><dt>Active managed products</dt><dd>{report.activeProducts}</dd></div>
      <div><dt>Archived managed products</dt><dd>{report.archivedProducts}</dd></div>
      <div><dt>Open enquiries</dt><dd>{report.openEnquiries}</dd></div>
      <div><dt>Active offers</dt><dd>{report.activeOffers}</dd></div>
      {report.orderStatuses?.map(item => <div key={item.label}><dt>{item.label.replace(/_/g, ' ').toLowerCase()} orders</dt><dd>{item.count}</dd></div>)}
    </dl>}
    {report === null && <button type="button" className="ks-admin-edit" onClick={retry}>Retry analytics</button>}
    {report === undefined && <p role="status">Loading analytics…</p>}
    {report && !sales && !persistent && <p>Test payment reporting is unavailable.</p>}
    {sales && <dl className="ks-admin-report-metrics">
      <div><dt>Gross test revenue</dt><dd>{money(sales.revenuePaise)}</dd></div>
      <div><dt>Verified orders</dt><dd>{sales.orderCount}</dd></div>
      <div><dt>Average order value</dt><dd>{money(sales.averagePaise)}</dd></div>
      <div><dt>Recorded delivery fees</dt><dd>{money(sales.deliveryPaise)}</dd></div>
    </dl>}
    {!overview && report && <div className="ks-admin-report-grid">
      <section><h3>Daily revenue</h3>{sales?.trend.length ? <ol className="ks-admin-trend">
        {sales.trend.map(day => <li key={day.day}>
          <time dateTime={day.day}>{day.day}</time><meter aria-label={`Revenue on ${day.day}`} value={day.paise} max={peak} />
          <span>{money(day.paise)} · {day.orders} {day.orders === 1 ? 'order' : 'orders'}</span>
        </li>)}
      </ol> : <p>No verified payments in this period.</p>}</section>
      <section><h3>Top products</h3>{sales?.products.length ? <ol>
        {sales.products.map(product => <li key={product.id}>{product.label} · {product.count} units · {money(product.paise)}</li>)}
      </ol> : <p>No product snapshots in this period.</p>}</section>
      <section><h3>Top delivery cities</h3>{sales?.cities.length ? <ol>
        {sales.cities.map(city => <li key={city.label}>{city.label} · {city.count}</li>)}
      </ol> : <p>No delivery cities recorded in this period.</p>}</section>
      <section><h3>Most common enquiry topics</h3>{report.inquiryTopics.length ? <ol>
        {report.inquiryTopics.map(topic => <li key={topic.label}>{topic.label} · {topic.count}</li>)}
      </ol> : <p>No enquiries in this period.</p>}</section>
    </div>}
  </section>
}

export function AdminAudit() {
  const [days, setDays] = useState(30)
  const [action, setAction] = useState('')
  const [offset, setOffset] = useState(0)
  const { data: audit, retry } = useReport<Audit>('audit?' + new URLSearchParams({ days: String(days), action, offset: String(offset) }))
  return <section className="ks-admin-panel ks-admin-report">
    <div className="ks-admin-tools">
      <Period days={days} setDays={value => { setDays(value); setOffset(0) }} />
      <label>Action<select className="ks-control" name="audit-action-filter" value={action} onChange={event => { setAction(event.target.value); setOffset(0) }}>
        <option value="">All actions</option>{actions.map(value => <option key={value}>{value}</option>)}
      </select></label>
    </div>
    {audit === null && <button type="button" className="ks-admin-edit" onClick={retry}>Retry audit log</button>}
    {audit === undefined && <p role="status">Loading audit log…</p>}
    {audit && <><div className="ks-admin-table-scroll"><table>
      <thead><tr><th scope="col">Time (IST)</th><th scope="col">Admin</th><th scope="col">Action</th><th scope="col">Record</th><th scope="col">Details</th></tr></thead>
      <tbody>{audit.events.map(event => <tr key={event.id}>
        <td><time dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}</time></td>
        <td>{event.actor}</td><td>{event.action}</td><td>{event.reference ?? '—'}</td><td>{event.detail ?? '—'}</td>
      </tr>)}</tbody>
    </table></div>
    {!audit.events.length && <p>{action || offset ? 'No audit entries match these filters.' : 'No activity has been recorded in this period. Administrator sign-ins and changes appear here.'}</p>}
    <div className="ks-admin-tools">
      <button className="ks-admin-edit" type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</button>
      {audit.nextOffset !== null && <button className="ks-admin-edit" type="button" onClick={() => setOffset(audit.nextOffset!)}>Next</button>}
    </div></>}
  </section>
}
