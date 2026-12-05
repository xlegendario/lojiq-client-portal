// admin/payoutDue.js
//
// When a seller is due (28-11-2026): a fixed number of working days after the
// day their pair was delivered to the buyer. The delivery day itself does not
// count; weekends and Dutch public holidays do not count either.
//
// Delivery dates come from Supabase: shipment_deliveries for store orders and
// Member WTBs (written by the automation engine from AfterShip), and
// external_sales.delivered_at for External Sales deals (EXTD-).
//
// The term changes now and then (longer in busy periods), so it is a history
// in Supabase payout_terms: each row holds from which delivery day on a
// number of working days applies. A pair is due under the term that was in
// force on the day it was delivered; changing the term does not move what was
// already promised. Changed in the Seller Payouts tab. PAYOUT_WORKING_DAYS is
// only the fallback while that table cannot be read.

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

export const DEFAULT_PAYOUT_WORKING_DAYS = 7;

export function payoutWorkingDays(env = process.env) {
  const n = Number(env.PAYOUT_WORKING_DAYS);
  return Number.isInteger(n) && n >= 0 && n <= 60 ? n : DEFAULT_PAYOUT_WORKING_DAYS;
}

// The calendar day (YYYY-MM-DD) of a moment in Amsterdam.
export function amsterdamDay(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

const iso = (date) => date.toISOString().slice(0, 10);
const utcDay = (day) => new Date(`${day}T00:00:00Z`);
const plusDays = (date, n) => new Date(date.getTime() + n * 86_400_000);

// Easter Sunday (anonymous Gregorian algorithm).
function easter(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

const holidayCache = new Map();

// Dutch public holidays a business is closed on.
export function dutchHolidays(year) {
  if (holidayCache.has(year)) return holidayCache.get(year);

  const e = easter(year);
  // King's Day moves to the 26th when the 27th is a Sunday.
  const kings = new Date(Date.UTC(year, 3, 27));
  const days = new Set([
    `${year}-01-01`,
    iso(plusDays(e, 1)), // Easter Monday
    iso(kings.getUTCDay() === 0 ? plusDays(kings, -1) : kings),
    iso(plusDays(e, 39)), // Ascension Day
    iso(plusDays(e, 50)), // Whit Monday
    `${year}-12-25`,
    `${year}-12-26`
  ]);
  if (year % 5 === 0) days.add(`${year}-05-05`); // Liberation Day, every five years

  holidayCache.set(year, days);
  return days;
}

export function isWorkingDay(day) {
  const date = utcDay(day);
  const weekday = date.getUTCDay();
  return weekday !== 0 && weekday !== 6 && !dutchHolidays(date.getUTCFullYear()).has(day);
}

// `n` working days after `day` (YYYY-MM-DD), not counting `day` itself.
export function addWorkingDays(day, n) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text(day))) return "";
  let date = utcDay(day);
  let left = n;

  while (left > 0) {
    date = plusDays(date, 1);
    if (isWorkingDay(iso(date))) left -= 1;
  }

  return iso(date);
}

// The working days in force on a delivery day: the latest term that started
// on or before it. terms: [{ effective_from, working_days }].
export function termFor(day, terms, fallback = DEFAULT_PAYOUT_WORKING_DAYS) {
  let found = null;
  for (const term of terms || []) {
    const from = text(term.effective_from).slice(0, 10);
    if (from && from <= day && (!found || from > found.from)) found = { from, days: Number(term.working_days) };
  }
  return found && Number.isInteger(found.days) ? found.days : fallback;
}

// The due day for a delivery moment, or "" when there is none. termsOrDays is
// a number of working days, or the term history.
export function dueDay(deliveredAt, termsOrDays) {
  const day = amsterdamDay(deliveredAt);
  if (!day) return "";
  const days = Array.isArray(termsOrDays) ? termFor(day, termsOrDays) : termsOrDays;
  return addWorkingDays(day, days);
}

/*
 * The term history (Supabase payout_terms).
 * db: createSupabaseRest (admin/externalSalesSync.js)
 */
export class PayoutTermError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function createPayoutTerms({ db, fallback = DEFAULT_PAYOUT_WORKING_DAYS }) {
  async function list() {
    const rows = await db.get("payout_terms?select=id,effective_from,working_days,note,created_by,created_at&order=effective_from.asc");
    return (rows || []).map((row) => ({ ...row, effective_from: text(row.effective_from).slice(0, 10) }));
  }

  // A term from a delivery day on. The same day again replaces that row.
  async function set({ effectiveFrom, workingDays, note = "", actor = "" }) {
    const from = text(effectiveFrom);
    const days = Number(workingDays);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(new Date(`${from}T00:00:00Z`).getTime())) throw new PayoutTermError("Pick the delivery day the term starts on.");
    if (!Number.isInteger(days) || days < 0 || days > 60) throw new PayoutTermError("Working days must be a whole number from 0 to 60.");
    if (text(note).length > 200) throw new PayoutTermError("Keep the note under 200 characters.");

    await db.insert("payout_terms?on_conflict=effective_from", [{
      effective_from: from, working_days: days, note: text(note), created_by: text(actor), created_at: new Date().toISOString()
    }], "resolution=merge-duplicates,return=minimal");
    return list();
  }

  // Taking a term back; the first one stays so there is always one.
  async function remove(id) {
    const all = await list();
    if (!all.some((term) => String(term.id) === String(id))) throw new PayoutTermError("That term no longer exists.", 404);
    if (all.length <= 1) throw new PayoutTermError("There has to be at least one term.");
    await db.remove(`payout_terms?id=eq.${encodeURIComponent(String(id))}`);
    return list();
  }

  return { list, set, remove, fallback };
}

/*
 * Delivery dates for a list of references (ORD-, MWTB-, EXTD-), from Supabase.
 * Returns Map reference -> { delivered_at, source }.
 *
 * db: createSupabaseRest (admin/externalSalesSync.js)
 */
export function createDeliveryLookup({ db }) {
  return async function deliveriesFor(references) {
    const out = new Map();
    const refs = [...new Set(references.map(text).filter(Boolean))];
    const orders = refs.filter((ref) => /^(ORD|MWTB)-\d+$/i.test(ref));
    const deals = refs.filter((ref) => /^EXTD-\d+$/i.test(ref));

    for (let i = 0; i < orders.length; i += 150) {
      const list = orders.slice(i, i + 150).map((ref) => `"${ref}"`).join(",");
      const rows = await db.get(`shipment_deliveries?select=reference,delivered_at,source&reference=in.(${encodeURIComponent(list)})`);
      for (const row of rows || []) out.set(row.reference, { delivered_at: row.delivered_at, source: row.source });
    }

    const saleIds = [];
    for (let i = 0; i < deals.length; i += 150) {
      const numbers = deals.slice(i, i + 150).map((ref) => Number(ref.replace(/\D/g, ""))).join(",");
      const rows = await db.get(`external_sales?select=id,deal_number,delivered_at&deal_number=in.(${numbers})`);
      for (const row of rows || []) {
        saleIds.push(row.id);
        if (row.delivered_at) out.set(`EXTD-${String(row.deal_number).padStart(6, "0")}`, { delivered_at: row.delivered_at, source: "external_sales" });
      }
    }

    // A deal can ship in several parcels (05-12-2026): each pair is delivered
    // when its own shipment is, not when the deal's last parcel is. Keyed
    // unit:<Inventory Units record id>.
    const pairs = [];
    for (let i = 0; i < saleIds.length; i += 100) {
      const ids = saleIds.slice(i, i + 100).join(",");
      const rows = await db.get(`external_sale_pairs?select=inventory_unit_record_id,shipment_id&shipment_id=not.is.null&sale_id=in.(${ids})`);
      pairs.push(...(rows || []).filter((row) => row.inventory_unit_record_id));
    }
    const shipmentIds = [...new Set(pairs.map((row) => row.shipment_id))];
    const shipped = new Map();
    for (let i = 0; i < shipmentIds.length; i += 100) {
      const ids = shipmentIds.slice(i, i + 100).join(",");
      const rows = await db.get(`shipments?select=id,delivered_at&delivered_at=not.is.null&id=in.(${ids})`);
      for (const row of rows || []) shipped.set(row.id, row.delivered_at);
    }
    for (const pair of pairs) {
      const at = shipped.get(pair.shipment_id);
      if (at) out.set(`unit:${pair.inventory_unit_record_id}`, { delivered_at: at, source: "shipment" });
    }

    return out;
  };
}

/*
 * Warehouse arrivals (04-12-2026). A consignor whose marketplace label we
 * cannot use (Woovin outside DPD) ships the pair to us first and we send it
 * on. To him, "delivered" is when we have it, so his pair is due from our
 * scan plus INBOUND_HANDLING_DAYS working days of handling, then the normal
 * term - and never later than the buyer's delivery would make it.
 * Written by the KC portal's label-after-arrival (Supabase inbound_arrivals).
 *
 * Returns Map reference -> { received_at }.
 */
export const INBOUND_HANDLING_DAYS = 2;

export function createArrivalLookup({ db }) {
  return async function arrivalsFor(references) {
    const out = new Map();
    const refs = [...new Set(references.map(text).filter((ref) => /^(ORD|MWTB)-\d+$/i.test(ref)))];
    for (let i = 0; i < refs.length; i += 150) {
      const list = refs.slice(i, i + 150).map((ref) => `"${ref}"`).join(",");
      const rows = await db.get(`inbound_arrivals?select=reference,received_at&reference=in.(${encodeURIComponent(list)})`);
      for (const row of rows || []) out.set(row.reference, { received_at: row.received_at });
    }
    return out;
  };
}

/*
 * Write a delivery by hand (the admin's Mark Delivered): today, unless the
 * engine already wrote the real one.
 */
export async function recordManualDelivery(db, { reference, kind, recordId, trackingNumber = "" }) {
  if (!/^(ORD|MWTB)-\d+$/i.test(text(reference))) return false;
  await db.insert("shipment_deliveries?on_conflict=reference", [{
    reference: text(reference),
    kind,
    airtable_record_id: text(recordId),
    tracking_number: text(trackingNumber),
    delivered_at: new Date().toISOString(),
    source: "manual"
  }], "resolution=ignore-duplicates,return=minimal");
  return true;
}
