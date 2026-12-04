// admin/paymentsLog.js
//
// Payments Log (Payouts › Payments Log, 04-12-2026): what was paid per day,
// for Dario's partner, who closes the sellers' tickets on Discord and asks for
// a review. Before, Dario posted that in Discord by hand.
//
// Read from the admin action log (admin_audit_log): every way a unit goes to
// Paid writes one entry per unit (Mark paid, the ING file, Mollie, PayPal).
// The units themselves come from Airtable, for the ticket, seller and amount.
// The two ticks per unit, ticket closed and review asked, are kept in
// Supabase payout_followups.

import { loadPayoutRows } from "./adminPayouts.js";

const text = (v) => (v == null ? "" : String(v)).trim();

export const PAID_ACTIONS = {
  "Payout marked paid": "Mark paid",
  "Payout exported and marked paid": "ING file",
  "Payout sent to Mollie and marked paid": "Mollie"
};

const amsterdamDay = (iso) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
};

/** How a unit was paid, from the action and its Payment Note. */
export function paidHow(action, note = "") {
  if (/^paypal\b/i.test(text(note))) return "PayPal";
  return PAID_ACTIONS[text(action)] || text(action);
}

/**
 * entries: audit rows (created_at, actor_name, action, record_id); rows:
 * Map unit id → payout row; ticks: Map unit id → payout_followups row.
 * Returns days, newest first, each with its sellers and their units.
 */
export function buildPaymentsLog({ entries, rows, ticks = new Map() }) {
  // The last time a unit went to Paid counts (paid, unpaid, paid again).
  const last = new Map();
  for (const e of entries) {
    const id = text(e.record_id);
    if (!rows.has(id)) continue;
    if (!last.has(id) || text(e.created_at) > text(last.get(id).created_at)) last.set(id, e);
  }

  const days = new Map();
  for (const [id, e] of last) {
    const row = rows.get(id);
    // Back on To Pay since: not paid any more.
    if (row.status && row.status !== "Paid") continue;
    const day = amsterdamDay(e.created_at);
    if (!days.has(day)) days.set(day, new Map());
    const sellers = days.get(day);
    const key = row.seller_record_id || row.seller.name;
    if (!sellers.has(key)) sellers.set(key, { seller: row.seller, units: [], total: 0 });
    const s = sellers.get(key);
    const tick = ticks.get(id) || {};
    s.units.push({
      id,
      item: row.item,
      ticket: row.reference_id,
      reference: row.reference,
      product: [row.product, row.size].filter(Boolean).join(" · "),
      amount: row.amount,
      how: paidHow(e.action, row.payment_note),
      note: row.payment_note,
      at: text(e.created_at),
      by: text(e.actor_name),
      ticket_closed: Boolean(tick.ticket_closed_at),
      review_asked: Boolean(tick.review_asked_at)
    });
    s.total = Math.round((s.total + row.amount) * 100) / 100;
  }

  return [...days.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([day, sellers]) => {
      const list = [...sellers.values()]
        .map((s) => ({ ...s, units: s.units.sort((a, b) => a.at.localeCompare(b.at)) }))
        .sort((a, b) => a.units[0].at.localeCompare(b.units[0].at));
      const units = list.flatMap((s) => s.units);
      return {
        day,
        sellers: list,
        count: units.length,
        total: Math.round(units.reduce((sum, u) => sum + u.amount, 0) * 100) / 100,
        open: units.filter((u) => !u.ticket_closed || !u.review_asked).length
      };
    });
}

/*
 * deps: { airtable, db (createSupabaseRest) }
 */
export function createPaymentsLog({ airtable, db }) {
  return {
    async load({ days = 14 } = {}) {
      const back = Math.min(Math.max(Number(days) || 14, 1), 120);
      const since = new Date(Date.now() - back * 86_400_000).toISOString();
      const actions = Object.keys(PAID_ACTIONS).map((a) => `"${a}"`).join(",");
      const entries = [];
      for (let offset = 0; offset < 20_000; offset += 1000) {
        const page = await db.get(`admin_audit_log?select=created_at,actor_name,action,record_id&action=in.(${encodeURIComponent(actions)})&created_at=gte.${encodeURIComponent(since)}&order=created_at.asc&limit=1000&offset=${offset}`);
        entries.push(...page);
        if (page.length < 1000) break;
      }
      const ids = [...new Set(entries.map((e) => text(e.record_id)).filter((id) => /^rec[A-Za-z0-9]{14}$/.test(id)))];
      const rows = new Map();
      for (let i = 0; i < ids.length; i += 500) {
        for (const row of await loadPayoutRows(airtable, ids.slice(i, i + 500), { skipMissing: true })) rows.set(row.id, row);
      }
      const ticks = new Map();
      for (let i = 0; i < ids.length; i += 150) {
        const part = ids.slice(i, i + 150).map((id) => `"${id}"`).join(",");
        for (const t of await db.get(`payout_followups?select=*&unit_id=in.(${part})`)) ticks.set(t.unit_id, t);
      }
      return { days: buildPaymentsLog({ entries, rows, ticks }), since: since.slice(0, 10) };
    },

    /** One tick: ticket closed or review asked, on or off, for these units. */
    async tick({ ids, what, on = true, by = "" }) {
      const clean = [...new Set((Array.isArray(ids) ? ids : []).map(text).filter((id) => /^rec[A-Za-z0-9]{14}$/.test(id)))];
      if (!clean.length) throw Object.assign(new Error("No units."), { status: 400 });
      const column = what === "ticket" ? "ticket_closed" : what === "review" ? "review_asked" : "";
      if (!column) throw Object.assign(new Error("Tick ticket or review."), { status: 400 });
      const now = new Date().toISOString();
      const rows = clean.map((unit_id) => ({ unit_id, [`${column}_at`]: on ? now : null, [`${column}_by`]: on ? text(by) || null : null, updated_at: now }));
      await db.insert("payout_followups?on_conflict=unit_id", rows, "resolution=merge-duplicates,return=minimal");
      return { count: clean.length };
    }
  };
}
