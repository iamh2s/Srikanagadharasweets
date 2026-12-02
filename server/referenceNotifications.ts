import type { DatabaseSync } from 'node:sqlite'
import nodemailer from 'nodemailer'

type Channel = 'email' | 'sms'
type Job = { reference: string; kind: 'order' | 'ticket'; recipient: string; attempts: number }
type Send = (recipient: string, subject: string, message: string) => Promise<void>
const lease = 120_000
const maxAttempts = 5

export function referenceNotifications(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS reference_notifications (
    kind TEXT NOT NULL, reference TEXT NOT NULL, channel TEXT NOT NULL, recipient TEXT,
    nextAt INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, sentAt INTEGER,
    PRIMARY KEY (kind, reference, channel)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reference_notifications_due ON reference_notifications(channel, nextAt)
    WHERE recipient IS NOT NULL`)
  const claim = db.prepare(`UPDATE reference_notifications
    SET attempts = attempts + 1, nextAt = ?
    WHERE rowid = (SELECT rowid FROM reference_notifications
      WHERE channel = ? AND recipient IS NOT NULL AND nextAt <= ? AND attempts < ${maxAttempts}
      ORDER BY nextAt, rowid LIMIT 1)
    RETURNING reference, kind, recipient, attempts`)
  const settle = db.prepare(`UPDATE reference_notifications SET
    recipient = CASE WHEN ? OR attempts >= ${maxAttempts} THEN NULL ELSE recipient END,
    sentAt = ?, nextAt = ?
    WHERE kind = ? AND reference = ? AND channel = ? AND attempts = ?`)
  return {
    async deliver(channel: Channel, send: Send, now = Date.now) {
      const started = now()
      const job = claim.get(started + lease, channel, started) as Job | undefined
      if (!job) return false
      const label = job.kind === 'order' ? 'Order reference' : 'Enquiry ticket'
      const subject = label + ' ' + job.reference
      const message = 'Sri Kanagadhara Sweets. ' + (job.kind === 'order' ? 'Payment confirmed. ' : 'Enquiry received. ') + subject + '.'
      let sent = false
      try { await send(job.recipient, subject, message); sent = true } catch { /* Retry without logging recipient or provider data. */ }
      const finished = now()
      settle.run(Number(sent), sent ? finished : null, finished + 30_000 * 2 ** (job.attempts - 1),
        job.kind, job.reference, channel, job.attempts)
      return true
    },
  }
}

export function startReferenceNotifications(queue: ReturnType<typeof referenceNotifications>) {
  const { GMAIL_SMTP_USER: user, GMAIL_APP_PASSWORD: pass, TWILIO_ACCOUNT_SID: sid,
    TWILIO_AUTH_TOKEN: token, TWILIO_MESSAGING_SERVICE_SID: service } = process.env
  const senders: [Channel, Send][] = []
  if (user && pass) {
    const mail = nodemailer.createTransport({
      service: 'gmail', auth: { user, pass: pass.replace(/\s/g, '') },
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
      disableFileAccess: true, disableUrlAccess: true,
    })
    senders.push(['email', async (to, subject, text) => {
      const result = await mail.sendMail({ from: { name: 'Sri Kanagadhara Sweets', address: user }, to: { name: '', address: to }, subject, text })
      if (!result.accepted.length) throw new Error('Reference email not accepted')
    }])
  }
  if (sid && /^AC[\da-f]{32}$/i.test(sid) && token && service && /^MG[\da-f]{32}$/i.test(service)) {
    const authorization = 'Basic ' + Buffer.from(sid + ':' + token).toString('base64')
    senders.push(['sms', async (to, _subject, message) => {
      const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Authorization: authorization },
        body: new URLSearchParams({ To: to, MessagingServiceSid: service, Body: message }),
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error('Reference SMS not accepted')
    }])
  }
  let active: Promise<unknown> | undefined
  const tick = () => {
    if (active) return
    active = Promise.allSettled(senders.map(([channel, send]) => queue.deliver(channel, send)))
      .finally(() => { active = undefined })
  }
  const timer = senders.length ? setInterval(tick, 3000) : undefined
  if (timer) { timer.unref(); tick() }
  return async () => { clearInterval(timer); await active }
}
