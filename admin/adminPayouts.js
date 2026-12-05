// admin/adminPayouts.js
//
// Payouts: what we still owe sellers. Every Inventory Unit on Payment Status
// "To Pay", grouped per seller with their Payout Info, so it can be paid by
// hand in the bank and then marked Paid here.
//
// Paid by hand in the bank, or (30-11-2026) through a SEPA file for ING
// Zakelijk made from the selection (exportPayouts, admin/sepaExport.js).
// Sellers Database is only read.
//
// Note: "To Pay" is set as soon as a unit is sold or allocated, before it has
// shipped. Shipping Status is shown and filterable for that reason; nothing
// is filtered out by default.
//
// Due date (28-11-2026): a seller is paid a fixed number of working days after
// the pair was delivered (admin/payoutDue.js). Each unit carries the delivery
// day of its reference (Ticket Number, else the linked order / WTB / deal) and
// the day it is due; units without a delivery yet have neither.

import { INBOUND_HANDLING_DAYS, addWorkingDays, amsterdamDay, termFor } from "./payoutDue.js";
import { buildPain001, ibanFrom, validIban } from "./sepaExport.js";

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const first = (value) => (Array.isArray(value) ? value[0] : value);

export const UNIT_TABLE = "Inventory Units";
const SELLERS = "Sellers Database";

export const PAYOUT_FIELDS = [
  "Item ID", "Type", "Product Name", "SKU", "Size", "Picture", "VAT Type",
  "Purchase Price", "Shipping Deduction", "Final Purchase Price", "Payment Status", "Purchase Date",
  "Verification Status", "Availability Status",
  "Seller ID", "Seller Name", "Seller Company Name", "Seller ID (Lookup)",
  "Unfulfilled Orders Log", "Shopify Order Number", "Store Name", "Shipping Status", "Tracking URL (from Unfulfilled Orders Log)",
  "Member WTBs", "Member WTB ID", "Shipping Status (MWTB)", "Tracking URL (MWTB)",
  "External Deal ID", "Ticket Number", "Payment Note"
];

const TICKET_ORDER_FIELDS = ["Order ID", "Store Name", "Shopify Order Number", "Shipping Status", "Tracking URL"];

export const SELLER_FIELDS = ["Seller ID", "Full Name", "Company Name", "Discord", "Payout Info"];

// Suppliers paid per batch, not as normal sellers: never in Seller Payouts
// (Dario, 04-12-2026).
export const BATCH_PAID_SELLERS = new Set(["SE-00455"]);

export const SHIPPING_FILTERS = ["all", "shipped", "delivered", "shipped_or_delivered", "not_shipped"];

class PayoutError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

const money = (value) => {
  const n = Number(first(value));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

const webUrl = (value) => {
  const raw = text(first(value));
  return /^https?:\/\//i.test(raw) ? raw : "";
};

async function selectAll(airtable, table, options) {
  const records = [];
  let offset = "";

  do {
    const page = await airtable.select(table, { ...options, pageSize: 100, offset });
    records.push(...page.records);
    offset = page.offset;
  } while (offset && records.length < 5000);

  return records;
}

/*
 * Ticket Number is the purchase the seller is owed for (26-11-2026). The order
 * link moves on when the pair is sold again: a pair that came back on a return
 * and stays ours gets linked to its next sale, so ORD-030157's pair showed up
 * as ORD-034826 with no shipping status and could not be found on the old
 * number. When the ticket is an order other than the linked one, that ticket
 * order supplies the store and shipping, and the new order is shown beside it.
 */
function unitRow(record, sellers, orderIds = new Map(), ticketOrders = new Map()) {
  const f = record.fields || {};
  const sellerId = first(f["Seller ID"]);
  const seller = sellers.get(sellerId) || {};

  const onOrder = Boolean(first(f["Unfulfilled Orders Log"]));
  const onWtb = Boolean(first(f["Member WTBs"])) || Boolean(first(f["Member WTB ID"]));
  // An external sale has no order row, only its deal number on the unit.
  const deal = text(f["External Deal ID"]);
  const picture = Array.isArray(f.Picture) && f.Picture[0] ? f.Picture[0].thumbnails?.small?.url || f.Picture[0].url || "" : "";

  let reference = "";
  // The unit has no Order ID lookup; it is read from the linked order.
  const orderId = onOrder ? text(orderIds.get(first(f["Unfulfilled Orders Log"]))) : "";
  if (onOrder) reference = [orderId, text(first(f["Store Name"])), text(first(f["Shopify Order Number"]))].filter(Boolean).join(" · ");
  else if (onWtb) reference = text(first(f["Member WTB ID"]));
  else if (deal) reference = deal;

  const ticket = text(f["Ticket Number"]);
  const nowOn = ticket && orderId && ticket !== orderId ? orderId : "";
  const original = nowOn && /^ORD-\d+$/.test(ticket) ? ticketOrders.get(ticket) || null : null;
  const linkedId = onOrder ? orderId : onWtb ? text(first(f["Member WTB ID"])) : deal;
  const shopify = original
    ? [text(first(original["Store Name"])), text(first(original["Shopify Order Number"]))].filter(Boolean).join(" · ")
    : onOrder ? [text(first(f["Store Name"])), text(first(f["Shopify Order Number"]))].filter(Boolean).join(" · ") : "";
  if (ticket) reference = [ticket, shopify, nowOn && `now on ${nowOn}`].filter(Boolean).join(" · ");
  // The store the pair was sold to, as its own column (04-12-2026).
  const store = original ? text(first(original["Store Name"])) : onOrder ? text(first(f["Store Name"])) : onWtb ? "Member WTB" : deal ? "External Sale" : "";
  const shopifyNumber = original ? text(first(original["Shopify Order Number"])) : onOrder ? text(first(f["Shopify Order Number"])) : "";

  return {
    id: record.id,
    seller_record_id: sellerId || "",
    item: text(f["Item ID"]),
    type: text(f.Type),
    product: text(f["Product Name"]),
    sku: text(f.SKU),
    size: text(f.Size),
    picture,
    vat: text(f["VAT Type"]),
    purchase: money(f["Purchase Price"]),
    deduction: money(f["Shipping Deduction"]),
    amount: money(f["Final Purchase Price"]),
    verification: text(f["Verification Status"]),
    availability: text(f["Availability Status"]),
    reference,
    // Just the ID, for pasting into the bank transfer's description.
    reference_id: ticket || linkedId,
    linked_id: linkedId,
    now_on: nowOn,
    shopify,
    store,
    shopify_number: shopifyNumber,
    shipping: original ? text(first(original["Shipping Status"])) : onOrder ? text(first(f["Shipping Status"])) : onWtb ? text(first(f["Shipping Status (MWTB)"])) : "",
    track: original ? webUrl(original["Tracking URL"]) : onOrder ? webUrl(f["Tracking URL (from Unfulfilled Orders Log)"]) : onWtb ? webUrl(f["Tracking URL (MWTB)"]) : "",
    date: text(f["Purchase Date"]),
    seller: {
      id: text(seller["Seller ID"]) || text(first(f["Seller ID (Lookup)"])),
      // Company Name when there is one, otherwise the person.
      name: text(seller["Company Name"]) || text(seller["Full Name"]) || text(first(f["Seller Company Name"])) || text(first(f["Seller Name"])) || "Unknown seller",
      person: text(seller["Full Name"]) || text(first(f["Seller Name"])),
      // The Discord name is how most sellers are recognised.
      discord: text(seller.Discord),
      payout_info: text(seller["Payout Info"])
    }
  };
}

// Due first (earliest on top), then units not delivered yet by purchase date.
export function byDue(a, b) {
  if (a.due && b.due) return a.due.localeCompare(b.due) || (a.delivered || "").localeCompare(b.delivered || "");
  if (a.due) return -1;
  if (b.due) return 1;
  return (a.date || "").localeCompare(b.date || "");
}

function matchesShipping(row, filter) {
  switch (filter) {
    case "shipped": return row.shipping === "Shipped";
    case "delivered": return row.shipping === "Delivered";
    case "shipped_or_delivered": return row.shipping === "Shipped" || row.shipping === "Delivered";
    case "not_shipped": return row.shipping !== "Shipped" && row.shipping !== "Delivered";
    default: return true;
  }
}

async function loadSellers(airtable, ids) {
  const sellers = new Map();
  const unique = [...new Set(ids.filter(Boolean))];

  for (let i = 0; i < unique.length; i += 50) {
    const found = await airtable.byIds(SELLERS, unique.slice(i, i + 50), SELLER_FIELDS);
    for (const [id, fields] of found) sellers.set(id, fields);
  }

  return sellers;
}

async function loadOrderIds(airtable, ids) {
  const out = new Map();
  const unique = [...new Set(ids.filter(Boolean))];

  for (let i = 0; i < unique.length; i += 50) {
    const found = await airtable.byIds("Unfulfilled Orders Log", unique.slice(i, i + 50), ["Order ID"]);
    for (const [id, fields] of found) out.set(id, fields["Order ID"]);
  }

  return out;
}

// The orders named in Ticket Number, by Order ID, for units linked elsewhere since.
async function loadTicketOrders(airtable, orderIds) {
  const out = new Map();
  const unique = [...new Set(orderIds.filter((id) => /^ORD-\d+$/.test(id)))];

  for (let i = 0; i < unique.length; i += 30) {
    const formula = `OR(${unique.slice(i, i + 30).map((id) => `{Order ID} = '${id}'`).join(", ")})`;
    const records = await selectAll(airtable, "Unfulfilled Orders Log", { formula, fields: TICKET_ORDER_FIELDS });
    for (const record of records) out.set(text(record.fields?.["Order ID"]), record.fields || {});
  }

  return out;
}

/*
 * Every unit on To Pay, grouped per seller: the seller owed the most on top.
 *
 * Inactive is left out (23-09-2026): a unit made for a sale that was then
 * cancelled is switched off and its purchase credited, so nothing is owed
 * for it - it would otherwise sit here asking to be paid for a pair that
 * went back to the seller.
 */
/*
 * openReturns: (unitIds) -> Map of the units with a return still running.
 * Such a unit shows its return. Whether the seller is owed is only known once
 * the pair is scanned back in, so paying it asks for a second confirmation
 * (payAnyway) - but it can be paid: the seller may be owed regardless.
 */
export async function loadPayouts(airtable, { shipping = "all", type = "", search = "" } = {}, { openReturns = null, deliveriesFor = null, arrivalsFor = null, workingDays = 7, terms = null } = {}) {
  // The term history when there is one, else one number for every delivery.
  const history = Array.isArray(terms) && terms.length ? terms : [{ effective_from: "1970-01-01", working_days: workingDays }];

  const records = await selectAll(airtable, UNIT_TABLE, {
    formula: `AND({Payment Status} = 'To Pay', {Availability Status} != 'Inactive')`,
    fields: PAYOUT_FIELDS
  });
  const sellers = await loadSellers(airtable, records.map((record) => first(record.fields?.["Seller ID"])));

  const needle = text(search).toLowerCase();
  const orderIds = await loadOrderIds(airtable, records.map((record) => first(record.fields?.["Unfulfilled Orders Log"])));
  const movedTickets = records
    .map((record) => [text(record.fields?.["Ticket Number"]), text(orderIds.get(first(record.fields?.["Unfulfilled Orders Log"])))])
    .filter(([ticket, orderId]) => ticket && orderId && ticket !== orderId)
    .map(([ticket]) => ticket);
  const ticketOrders = await loadTicketOrders(airtable, movedTickets).catch(() => new Map());
  const allRows = records.map((record) => unitRow(record, sellers, orderIds, ticketOrders))
    .filter((row) => !BATCH_PAID_SELLERS.has(row.seller.id));

  if (openReturns) {
    const running = await openReturns(allRows.map((row) => row.id)).catch(() => new Map());
    for (const row of allRows) {
      const found = running.get(row.id);
      if (found) row.return = { number: `RET-${found.return_number}`, status: found.status };
    }
  }

  // Supabase unreachable must not take the payout list down with it.
  const deliveries = deliveriesFor
    ? await deliveriesFor(allRows.flatMap((row) => [row.reference_id, row.linked_id])).catch((err) => {
        console.error("[payouts] delivery dates not read:", err.message);
        return new Map();
      })
    : new Map();

  const arrivals = arrivalsFor
    ? await arrivalsFor(allRows.flatMap((row) => [row.reference_id, row.linked_id])).catch((err) => {
        console.error("[payouts] warehouse arrivals not read:", err.message);
        return new Map();
      })
    : new Map();

  for (const row of allRows) {
    // The ticket's own delivery; the linked sale's when the ticket has none.
    // An External Sales pair's own parcel goes before the deal's date.
    const found = deliveries.get(`unit:${row.id}`) || deliveries.get(row.reference_id) || deliveries.get(row.linked_id) || null;
    row.delivered = found ? amsterdamDay(found.delivered_at) : "";
    row.delivered_source = found ? found.source : "";
    row.term_days = row.delivered ? termFor(row.delivered, history, workingDays) : null;
    row.due = row.delivered ? addWorkingDays(row.delivered, row.term_days) : "";

    // Sent to our warehouse first: due from our scan + handling + term, or
    // from the buyer's delivery when that comes first.
    const arrived = arrivals.get(row.reference_id) || arrivals.get(row.linked_id) || null;
    row.received = arrived ? amsterdamDay(arrived.received_at) : "";
    if (row.received) {
      const term = termFor(row.received, history, workingDays);
      const byScan = addWorkingDays(row.received, term + INBOUND_HANDLING_DAYS);
      if (!row.due || byScan < row.due) {
        row.due = byScan;
        row.term_days = term;
        row.due_rule = "warehouse";
      }
    }
  }

  const rows = allRows.filter((row) => {
    if (!matchesShipping(row, shipping)) return false;
    if (type && row.type !== type) return false;
    if (needle && ![row.seller.name, row.seller.person, row.seller.discord, row.seller.id, row.item, row.reference, row.product, row.sku].join(" ").toLowerCase().includes(needle)) return false;
    return true;
  });

  const groups = new Map();

  for (const row of rows) {
    const key = row.seller_record_id || `unknown:${row.seller.name}`;

    if (!groups.has(key)) groups.set(key, { key, seller: row.seller, rows: [], total: 0 });

    const group = groups.get(key);
    group.rows.push(row);
    group.total = Math.round((group.total + row.amount) * 100) / 100;
  }

  const list = [...groups.values()];
  for (const group of list) group.rows.sort(byDue);
  list.sort((a, b) => b.total - a.total);

  return {
    working_days: termFor(amsterdamDay(new Date()), history, workingDays),
    terms: history,
    groups: list,
    count: rows.length,
    total: Math.round(list.reduce((sum, group) => sum + group.total, 0) * 100) / 100,
    types: [...new Set(allRows.map((row) => row.type).filter(Boolean))].sort()
  };
}

// Mark these units Paid: the seller has been paid by hand in the bank.
// note: the Payment Note, the bank payment's total and code ("15490 (MON20260211)").
export async function markUnitsPaid({ ids, airtable, openReturns = null, note = "", payAnyway = false }) {
  const clean = [...new Set((Array.isArray(ids) ? ids : []).map(text).filter((id) => /^rec[A-Za-z0-9]{14}$/.test(id)))];
  const paymentNote = text(note);

  if (!clean.length) throw new PayoutError("Select at least one unit.", 400);
  if (paymentNote.length > 100) throw new PayoutError("Keep the Payment Note under 100 characters.", 400);
  if (clean.length > 200) throw new PayoutError("Mark at most 200 units paid at once.", 400);

  const found = await airtable.byIds(UNIT_TABLE, clean, ["Item ID", "Payment Status", "Final Purchase Price", "Seller ID", "Seller ID (Lookup)"]);

  for (const id of clean) {
    const f = found.get(id);
    if (!f) throw new PayoutError("One of the selected units no longer exists. Refresh the list.", 404);
    if (text(f["Payment Status"]) !== "To Pay") {
      throw new PayoutError(`${text(f["Item ID"]) || id} is not on To Pay anymore (${text(f["Payment Status"]) || "empty"}). Refresh the list.`);
    }
  }

  if (openReturns) {
    // Supabase unreachable is not a reason to stop paying people.
    const running = await openReturns(clean).catch((err) => {
      console.error("[payouts] open returns not checked:", err.message);
      return new Map();
    });
    const blocked = clean.filter((id) => running.has(id));
    if (blocked.length && !payAnyway) {
      throw new PayoutError(`${blocked.map((id) => `${text(found.get(id)["Item ID"])} (RET-${running.get(id).return_number})`).join(", ")}: a return is still running. Tick "Pay anyway" to pay it regardless.`, 409);
    }
  }

  const sellerIds = new Set(clean.map((id) => first(found.get(id)["Seller ID"]) || ""));
  if (sellerIds.size > 1) throw new PayoutError("Mark units paid one seller at a time.", 400);

  for (const id of clean) {
    await airtable.update(UNIT_TABLE, id, { "Payment Status": "Paid", ...(paymentNote ? { "Payment Note": paymentNote } : {}) });
  }

  const total = Math.round(clean.reduce((sum, id) => sum + money(found.get(id)["Final Purchase Price"]), 0) * 100) / 100;

  return {
    count: clean.length,
    total,
    seller: text(first(found.get(clean[0])["Seller ID (Lookup)"])),
    units: clean.map((id) => ({ id, item: text(found.get(id)["Item ID"]) }))
  };
}

export { PayoutError };

// ---------------------------------------------------------------- SEPA export

/*
 * How a seller is paid, from their Payout Info (free text, 04-12-2026):
 *   iban     a valid IBAN in it: ING file or Mollie
 *   paypal   no IBAN, but "PayPal" or an e-mail address: paid by hand in PayPal
 *   missing  neither: an IBAN has to be filled in first
 */
export function payoutChannel(payoutInfo) {
  const info = text(payoutInfo);
  const iban = ibanFrom(info);
  if (iban) return { kind: "iban", iban };
  const email = info.match(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+\.[a-z]{2,}/i)?.[0] || "";
  if (email || /pay\s*pal/i.test(info)) return { kind: "paypal", address: email || info };
  return { kind: "missing", text: info };
}

/**
 * An IBAN filled in in Payment Export, kept on the seller: it becomes Payout
 * Info when that was empty, otherwise it goes on a line of its own under what
 * was there, so nothing Dario wrote is lost. Returns the new Payout Info.
 */
export async function saveSellerIban({ airtable, sellerRecordId, iban }) {
  const id = text(sellerRecordId);
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) throw new PayoutError("Unknown seller.", 400);
  const clean = text(iban).toUpperCase().replace(/[\s.\-]/g, "");
  if (!validIban(clean)) throw new PayoutError(`${text(iban) || "That"} is not a valid IBAN.`, 400);
  const found = await airtable.byIds(SELLERS, [id], SELLER_FIELDS);
  if (!found.has(id)) throw new PayoutError("That seller no longer exists.", 404);
  const before = text(found.get(id)["Payout Info"]);
  if (ibanFrom(before) === clean) return { payout_info: before, iban: clean };
  const pretty = clean.replace(/(.{4})/g, "$1 ").trim();
  // A valid IBAN already there and another one now: Dario decides, not this.
  if (ibanFrom(before)) throw new PayoutError(`This seller already has ${ibanFrom(before)} in Payout Info. Change it in Airtable if it is wrong.`, 409);
  const after = before ? `${before}\nIBAN: ${pretty}` : pretty;
  await airtable.update(SELLERS, id, { "Payout Info": after });
  return { payout_info: after, iban: clean };
}

/** The payout rows of these units, as the list shows them, with the seller's IBAN. */
// skipMissing: leave out units that no longer exist (the Payments Log) instead of stopping.
export async function loadPayoutRows(airtable, ids, { openReturns = null, skipMissing = false } = {}) {
  const clean = [...new Set((Array.isArray(ids) ? ids : []).map(text).filter((id) => /^rec[A-Za-z0-9]{14}$/.test(id)))];
  if (!clean.length) throw new PayoutError("Select at least one unit.", 400);
  if (clean.length > 500) throw new PayoutError("Export at most 500 units at once.", 400);

  const found = new Map();
  for (let i = 0; i < clean.length; i += 50) {
    for (const [id, fields] of await airtable.byIds(UNIT_TABLE, clean.slice(i, i + 50), PAYOUT_FIELDS)) found.set(id, fields);
  }
  const missing = clean.find((id) => !found.has(id));
  if (missing && skipMissing) clean.splice(0, clean.length, ...clean.filter((id) => found.has(id)));
  else if (missing) throw new PayoutError("One of the selected units no longer exists. Refresh the list.", 404);

  const records = clean.map((id) => ({ id, fields: found.get(id) }));
  const sellers = await loadSellers(airtable, records.map((r) => first(r.fields["Seller ID"])));
  const orderIds = await loadOrderIds(airtable, records.map((r) => first(r.fields["Unfulfilled Orders Log"])));
  const rows = records.map((r) => {
    const row = unitRow(r, sellers, orderIds);
    row.status = text(r.fields["Payment Status"]);
    row.payment_note = text(r.fields["Payment Note"]);
    row.iban = ibanFrom(row.seller.payout_info);
    return row;
  });

  if (openReturns) {
    const running = await openReturns(clean).catch(() => new Map());
    for (const row of rows) if (running.has(row.id)) row.return = { number: `RET-${running.get(row.id).return_number}` };
  }
  return rows;
}

const cents = (n) => Math.round(Number(n) * 100);

/*
 * payments: [{ ids: [unit record ids], code }]. One id is a transfer for that
 * unit, its description the ticket only (never the Item ID). Several ids are a bulk
 * payment to one seller: the description is the code, and with markPaid the
 * units get the Payment Note "total (code)", the way Dario writes it by hand.
 * A single unit keeps its Payment Note.
 *
 * Returns the file and, with markPaid, marks every unit in it Paid.
 */
export async function exportPayouts({ payments, executionDate, markPaid = false, payAnyway = false, airtable, openReturns = null, today }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text(executionDate)) || executionDate < today) throw new PayoutError("Pick a payment date from today on.", 400);
  const { rows, transfers } = await planTransfers({ payments, payAnyway, airtable, openReturns });

  const stamp = new Date();
  const messageId = `KCP-${stamp.toISOString().replace(/\D/g, "").slice(0, 14)}`;
  const file = buildPain001({ messageId, createdAt: stamp, executionDate, payments: transfers });

  // ING books the whole file as one "Verzamelbetaling" with this id, whatever
  // the file asks (02-12-2026). That one bank payment is what every unit in it
  // was paid with, so the id is their Payment Note; the Rompslomp linking finds
  // the units back by it.
  const batchTotal = Math.round(transfers.reduce((s, t) => s + cents(t.amount), 0)) / 100;
  const batchNote = `${Number(batchTotal.toFixed(2))} (${messageId})`;
  let marked = 0;
  if (markPaid) {
    for (const t of transfers) {
      for (const u of t.units) {
        await airtable.update(UNIT_TABLE, u.id, { "Payment Status": "Paid", "Payment Note": batchNote });
        marked += 1;
      }
    }
  }

  return {
    xml: file,
    filename: `seller-payouts-${executionDate}-${messageId.slice(4)}.xml`,
    count: transfers.length,
    units: [...rows.values()].map((u) => ({ id: u.id, item: u.item, seller: u.seller.id })),
    total: batchTotal,
    batch: messageId,
    marked
  };
}

/*
 * The same payments from the Mollie Business Account (04-12-2026): one draft
 * transfer per payment, each waiting for approval in the Mollie app, after
 * which it goes out instantly. Mollie books every transfer on its own line, so
 * there is no batch id: a single unit keeps its Payment Note (its description
 * is its ticket and Item ID, as on ING), a bulk payment gets "total (code)" as
 * with Mark paid. The Idempotency-Key stops a double click paying twice.
 *
 * Units are marked Paid once their draft exists; one that fails stays on To
 * Pay and is reported, the others go on.
 */
export async function payPayoutsViaMollie({ payments, markPaid = true, payAnyway = false, airtable, openReturns = null, mollie }) {
  const { rows, transfers } = await planTransfers({ payments, payAnyway, airtable, openReturns });
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);

  const done = [];
  const failed = [];
  let marked = 0;
  for (const t of transfers) {
    try {
      const draft = await mollie.createDraftTransfer({
        name: t.name,
        iban: t.iban,
        amount: t.amount,
        description: t.description,
        idempotencyKey: `KCP-${t.units.map((u) => u.id).sort().join("-")}-${cents(t.amount)}`.slice(0, 255)
      });
      done.push({ ...t, draft: draft.id, status: draft.status });
      if (markPaid) {
        for (const u of t.units) {
          await airtable.update(UNIT_TABLE, u.id, { "Payment Status": "Paid", ...(t.note ? { "Payment Note": t.note } : {}) });
          marked += 1;
        }
      }
    } catch (err) {
      failed.push({ ...t, error: err.message });
    }
  }

  const sum = (list) => Math.round(list.reduce((s, t) => s + cents(t.amount), 0)) / 100;
  return {
    stamp,
    count: done.length,
    total: sum(done),
    marked,
    transfers: done.map((t) => ({ draft: t.draft, status: t.status, name: t.name, amount: t.amount, description: t.description })),
    failed: failed.map((t) => ({ name: t.name, amount: t.amount, items: t.units.map((u) => u.item), error: t.error })),
    units: done.flatMap((t) => t.units.map((u) => ({ id: u.id, item: u.item, seller: u.seller.id, draft: t.draft }))),
    rows: rows.size
  };
}

/** Checks the selection and turns it into transfers: [{ units, note, endToEnd, amount, name, iban, description }]. */
async function planTransfers({ payments, payAnyway, airtable, openReturns }) {
  const list = Array.isArray(payments) ? payments : [];
  if (!list.length) throw new PayoutError("Select at least one unit.", 400);

  const ids = list.flatMap((p) => (Array.isArray(p.ids) ? p.ids : []));
  if (new Set(ids).size !== ids.length) throw new PayoutError("A unit is in two payments.", 400);
  const rows = new Map((await loadPayoutRows(airtable, ids, { openReturns })).map((row) => [row.id, row]));

  for (const row of rows.values()) {
    if (row.status !== "To Pay") throw new PayoutError(`${row.item} is not on To Pay anymore (${row.status || "empty"}). Refresh the list.`);
    if (!row.iban) throw new PayoutError(`${row.item}: ${row.seller.name} has no valid IBAN in Payout Info.`, 400);
    if (!(row.amount > 0)) throw new PayoutError(`${row.item} has no payout amount.`, 400);
  }
  const returning = [...rows.values()].filter((row) => row.return);
  if (returning.length && !payAnyway) {
    throw new PayoutError(`${returning.map((row) => `${row.item} (${row.return.number})`).join(", ")}: a return is still running. Tick "Pay anyway" to pay it regardless.`, 409);
  }

  const transfers = list.map((p) => {
    const units = p.ids.map((id) => rows.get(text(id)));
    const sum = Math.round(units.reduce((s, u) => s + cents(u.amount), 0)) / 100;
    if (units.length === 1) {
      const u = units[0];
      return { units, note: "", endToEnd: u.item, amount: sum, name: u.seller.name, iban: u.iban, description: u.reference_id || u.item };
    }
    const code = text(p.code).toUpperCase();
    // The code Rompslomp's linking reads: 2-5 letters, the date, optional -n.
    if (!/^[A-Z]{2,5}20\d{6}(-\d+)?$/.test(code)) throw new PayoutError(`Bulk payment to ${units[0].seller.name}: the code must be letters and a date, like MON20263011.`, 400);
    if (new Set(units.map((u) => u.seller_record_id)).size > 1) throw new PayoutError("A bulk payment goes to one seller.", 400);
    return { units, note: `${Number(sum.toFixed(2))} (${code})`, endToEnd: code, amount: sum, name: units[0].seller.name, iban: units[0].iban, description: code };
  });

  return { rows, transfers };
}
