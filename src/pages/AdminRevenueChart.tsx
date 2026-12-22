import { useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import './AdminRevenueChart.css'

// The daily revenue bars shared by the Store overview and Analytics. Real numbers only; the caller decides what to say when there are none.
export const money = (paise: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(paise / 100)
const istDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' })
const dayLabel = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
const weekLabel = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' })

/** The note shown when the figures come from payments made in Razorpay Test Mode. */
export function TestSalesNote({ children }: { children?: ReactNode }) {
  return <p className="ah-test" role="note"><b>Test payments, not real sales.</b> The figures here count payments made in Razorpay Test Mode.{children}</p>
}

export type Day = { key: string; label: string; paise: number; orders: number }
// The server lists only days that had orders; the chart wants every day, so the quiet ones are filled in as zero.
export function lastDays(count: number, trend: { day: string; paise: number; orders: number }[]): Day[] {
  const base = Date.parse(istDay.format(new Date()) + 'T00:00:00Z')
  const byDay = new Map(trend.map(entry => [entry.day, entry]))
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(base - (count - 1 - index) * 86_400_000)
    const key = date.toISOString().slice(0, 10)
    return { key, label: dayLabel.format(date), paise: byDay.get(key)?.paise ?? 0, orders: byDay.get(key)?.orders ?? 0 }
  })
}


/** Longer periods are added up a week at a time so the bars stay wide enough to read. */
export function inWeeks(days: Day[]): Day[] {
  const weeks: Day[] = []
  for (let start = 0; start < days.length; start += 7) {
    const part = days.slice(start, start + 7)
    weeks.push({ key: part[0].key, label: 'Week of ' + weekLabel.format(new Date(part[0].key + 'T00:00:00Z')), paise: part.reduce((sum, day) => sum + day.paise, 0), orders: part.reduce((sum, day) => sum + day.orders, 0) })
  }
  return weeks
}

/** One bar a day: hatched, today black; arrow keys move between days, and the tip shows on hover and on focus. */
export function RevenueChart({ days, unit = 'day' }: { days: Day[]; unit?: 'day' | 'week' }) {
  const [active, setActive] = useState(days.length - 1)
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const peak = Math.max(1, ...days.map(day => day.paise))
  const current = Math.min(active, days.length - 1)
  function move(event: KeyboardEvent, index: number) {
    const target = event.key === 'ArrowLeft' ? index - 1 : event.key === 'ArrowRight' ? index + 1 : event.key === 'Home' ? 0 : event.key === 'End' ? days.length - 1 : -1
    if (target < 0 || target >= days.length) return
    event.preventDefault()
    setActive(target)
    buttons.current[target]?.focus()
  }
  return <div className="ah-chart" role="group" aria-label={`Revenue for each of the last ${days.length} ${unit}s. Use the left and right arrow keys to move between ${unit}s.`}>
    <span className="ah-chart-max" aria-hidden="true">{money(peak)}</span>
    <div className="ah-bars">{days.map((day, index) => {
      const text = `${day.label}: ${money(day.paise)}, ${day.orders} ${day.orders === 1 ? 'order' : 'orders'}`
      return <div className="ah-bar" key={day.key} data-today={(unit === 'day' && index === days.length - 1) || undefined}
        data-edge={index < (days.length > 7 ? 3 : 2) ? 'start' : index >= days.length - (days.length > 7 ? 3 : 2) ? 'end' : undefined}
        style={{ '--h': `${day.paise / peak * 100}%` } as CSSProperties}>
        <button type="button" ref={node => { buttons.current[index] = node }} tabIndex={index === current ? 0 : -1} aria-label={text}
          onKeyDown={event => move(event, index)} onFocus={() => setActive(index)} />
        <span className="ah-tip" aria-hidden="true"><b>{day.label}</b>{money(day.paise)} · {day.orders} {day.orders === 1 ? 'order' : 'orders'}</span>
      </div>
    })}</div>
    <div className="ah-axis" aria-hidden="true"><span>{days[0].label}</span><span>{days[days.length - 1].label}</span></div>
  </div>
}

