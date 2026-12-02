import type { DatabaseSync } from 'node:sqlite'

export function reportingDays(days: number, now = Date.now()) {
  const ist = 330 * 60_000
  const day = 86_400_000
  const first = Math.floor((now + ist) / day) * day - (days - 1) * day
  return { start: first - ist, date: (instant: number) => new Date(instant + ist).toISOString().slice(0, 10) }
}

export function auditStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_audit_events (
      id INTEGER PRIMARY KEY, occurredAt TEXT NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, reference TEXT, detail TEXT
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS audit_product_created AFTER INSERT ON catalog_products
      WHEN NEW.edited_by IS NOT NULL
      BEGIN
        INSERT INTO admin_audit_events(occurredAt,actor,action,reference,detail)
        VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'),NEW.edited_by,'Product created',CAST(NEW.id AS TEXT),NEW.name);
      END;`)
  const append = db.prepare(`INSERT INTO admin_audit_events(occurredAt,actor,action,reference,detail)
    VALUES(?,?,?,?,?)`)
  return {
    transaction<T>(change: () => T) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = change()
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    append(actor: string, action: string, reference: string | null = null, detail: string | null = null) {
      append.run(new Date().toISOString(), actor, action, reference, detail)
    },
    list({ action, days, offset }: { action: string; days: number; offset: number }, hasPayments: boolean) {
      const { start } = reportingDays(days)
      const events = `
        SELECT 'event-' || id AS id, occurredAt, actor, action, reference, detail FROM admin_audit_events
        UNION ALL SELECT 'product-' || id, changed_at, actor,
          CASE WHEN json_extract(after_edit,'$.archived') = 1 AND json_extract(before_edit,'$.archived') = 0
            THEN 'Product archived' WHEN json_type(after_edit,'$.bestSeller') IS NOT NULL THEN 'Bestseller changed'
            WHEN json_type(after_edit,'$.inStock') IS NOT NULL THEN 'Stock status changed' ELSE 'Product edited' END,
          CAST(product_id AS TEXT), CASE
            WHEN json_extract(after_edit,'$.archived') = 1 AND json_extract(before_edit,'$.archived') = 0 THEN NULL
            WHEN json_type(after_edit,'$.bestSeller') IS NOT NULL THEN CASE json_extract(after_edit,'$.bestSeller')
              WHEN 1 THEN 'Added to bestsellers' ELSE 'Removed from bestsellers' END
            WHEN json_type(after_edit,'$.inStock') IS NOT NULL THEN CASE json_extract(after_edit,'$.inStock')
              WHEN 1 THEN 'In stock' ELSE 'Out of stock' END
            ELSE trim(
              CASE WHEN json_extract(before_edit,'$.name') IS NOT json_extract(after_edit,'$.name') THEN 'Name, ' ELSE '' END ||
              CASE WHEN json_extract(before_edit,'$.category') IS NOT json_extract(after_edit,'$.category') THEN 'Category, ' ELSE '' END ||
              CASE WHEN json_extract(before_edit,'$.pricePaise') IS NOT json_extract(after_edit,'$.pricePaise') THEN 'Price, ' ELSE '' END ||
              CASE WHEN json_extract(before_edit,'$.description') IS NOT json_extract(after_edit,'$.description') THEN 'Description, ' ELSE '' END ||
              CASE WHEN json_extract(before_edit,'$.image') IS NOT json_extract(after_edit,'$.image') THEN 'Image, ' ELSE '' END, ', ')
            END FROM catalog_history
        UNION ALL SELECT 'inquiry-' || id, archivedAt, actor, 'Enquiry archived', id, NULL FROM admin_inquiry_archives
        ${hasPayments ? "UNION ALL SELECT 'order-' || reference, archivedAt, actor, 'Order archived', reference, NULL FROM admin_order_archives" : ''}
      `
      return db.prepare(`SELECT * FROM (${events}) WHERE occurredAt >= ? AND (? = '' OR action = ?)
        ORDER BY occurredAt DESC, id DESC LIMIT 51 OFFSET ?`).all(new Date(start).toISOString(), action, action, offset)
    },
  }
}
