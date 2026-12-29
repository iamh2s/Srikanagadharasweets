import { useEffect, useState } from 'react'
import { RevenueChart, TestSalesNote, inWeeks, lastDays, money } from './AdminRevenueChart'
import './AdminReporting.css'

export type Sales = {
  revenuePaise: number; deliveryPaise: number; orderCount: number; averagePaise: number
  // What the shop kept from the paid orders it cancelled: not a sale. Missing from an older server.
  keptPaise?: number
  trend: { day: string; paise: number; orders: number }[]
  products: { id: string; label: string; count: number; paise: number }[]
  cities: { label: string; count: number }[]
}
// previous, waiting and salesAreTest come from the server's analytics answer (docs/api-contracts.md); each may be missing on an older server.
export type Report = { sales: Sales | null; previous?: { revenuePaise: number; orderCount: number } | null
  waiting?: { toDispatch: number; deliveryCharge: number } | null; salesAreTest?: boolean; activeProducts?: number; archivedProducts?: number; openEnquiries?: number; activeOffers?: number;
  orderStatuses?: { label: string; count: number }[]; inquiryTopics: { label: string; count: number }[] }
type Audit = { events: { id: string; occurredAt: string; actor: string; action: string; reference: string | null; detail: string | null }[]; nextOffset: number | null }
const periods = [7, 30, 90, 365]
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1).toLowerCase()
const actions = ['Signed in', 'Signed out', 'Sessions revoked', 'Product created', 'Product edited', 'Product archived', 'Bestseller changed', 'Stock status changed',
  'Order archived', 'Enquiry archived', 'Enquiry status saved', 'Product restored', 'Category edited', 'Offer created', 'Offer edited', 'Offer archived', 'Inventory edited', 'Inventory removed', 'Category created', 'Enquiry created', 'Enquiry edited', 'Order restored', 'Enquiry restored', 'Order note saved']

export function useReport<T>(path: string) {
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

const periodLabel = (period: number) => (period === 365 ? 'Year' : period + ' days')
function Period({ days, setDays }: { days: number; setDays: (days: number) => void }) {
  return <div className="ar-switch" role="group" aria-label="Period">
    {periods.map(period => <button key={period} type="button" aria-pressed={days === period} aria-label={'Last ' + period + ' days'} onClick={() => setDays(period)}>{periodLabel(period)}</button>)}
  </div>
}

function Ranked({ rows, unit }: { rows: { label: string; count: number; note?: string }[]; unit: string }) {
  const peak = Math.max(1, ...rows.map(row => row.count))
  return <ol className="ar-ranked">{rows.map(row => <li key={row.label}>
    <span>{row.label}</span><b>{row.count} {unit}{row.note ? ' · ' + row.note : ''}</b>
    <i aria-hidden="true"><em style={{ inlineSize: `${row.count / peak * 100}%` }} /></i>
  </li>)}</ol>
}

export function AdminAnalytics({ persistent = false }: { persistent?: boolean }) {
  const [days, setDays] = useState(30)
  const [rank, setRank] = useState('units')
  const { data: report, retry } = useReport<Report>('analytics?days=' + days + '&rank=' + rank)
  const sales = report?.sales
  const daily = sales ? lastDays(days, sales.trend) : null
  const shades = ['black', 'white', 'grey', 'stone'] as const
  return <section className="ks-admin-panel ks-admin-report ar">
    <div className="ks-admin-panel-title"><h2>{persistent ? 'Store activity' : 'Revenue and demand'}</h2></div>
    <div className="ks-admin-tools"><Period days={days} setDays={setDays} />
      <label>Rank products by<select className="ks-control" name="report-ranking" value={rank} onChange={event => setRank(event.target.value)}>
        <option value="units">Units sold</option><option value="revenue">Item revenue</option>
      </select></label>
    </div>
    {persistent ? report && !sales && <p className="ar-calm">Sales totals appear only when live payments can be verified.</p>
      : <p>Verified Razorpay payments in INR. Totals include delivery fees and archived orders, grouped by order date in IST.</p>}
    {report?.salesAreTest && <TestSalesNote />}
    {report === null && <button type="button" className="ks-admin-edit" onClick={retry}>Retry analytics</button>}
    {report === undefined && <p role="status">Loading analytics…</p>}
    {report && !sales && !persistent && <p>Payment reporting is unavailable.</p>}
    {sales && <dl className="ks-admin-report-metrics ar-tiles">
      {[['Gross revenue', money(sales.revenuePaise)], ['Verified orders', sales.orderCount], ['Average order value', money(sales.averagePaise)], ['Recorded delivery fees', money(sales.deliveryPaise)]]
        .map(([label, value], index) => <div key={label} data-shade={shades[index]}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>}
    {(sales?.keptPaise ?? 0) > 0 && <p>Kept from cancelled orders {money(sales!.keptPaise!)}</p>}
    {report && <div className="ks-admin-report-grid">
      <section className="ar-wide"><h3>Daily revenue</h3>{daily && sales?.trend.length
        ? <RevenueChart key={days} days={days > 90 ? inWeeks(daily) : daily} unit={days > 90 ? 'week' : 'day'} />
        : <p>No verified payments in this period.</p>}</section>
      <section><h3>Top products</h3>{sales?.products.length
        ? <Ranked rows={sales.products.map(product => ({ label: product.label, count: product.count, note: money(product.paise) }))} unit="units" />
        : <p>No product snapshots in this period.</p>}</section>
      <section><h3>Top delivery cities</h3>{sales?.cities.length ? <Ranked rows={sales.cities} unit="orders" /> : <p>No delivery cities recorded in this period.</p>}</section>
    </div>}
    {persistent && report && <dl className="ks-admin-report-metrics ar-counts">
      <div><dt>Active managed products</dt><dd>{report.activeProducts}</dd></div>
      <div><dt>Archived managed products</dt><dd>{report.archivedProducts}</dd></div>
      <div><dt>Open enquiries</dt><dd>{report.openEnquiries}</dd></div>
      <div><dt>Active offers</dt><dd>{report.activeOffers}</dd></div>
      {report.orderStatuses?.map(item => <div key={item.label}><dt>{sentence(item.label.replace(/_/g, ' ') + ' orders')}</dt><dd>{item.count}</dd></div>)}
    </dl>}
    {report && <div className="ks-admin-report-grid ar-topics">
      <section><h3>Most common enquiry topics</h3>{report.inquiryTopics.length ? <Ranked rows={report.inquiryTopics} unit="enquiries" /> : <p>No enquiries in this period.</p>}</section>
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
