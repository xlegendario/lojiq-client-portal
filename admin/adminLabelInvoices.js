// admin/adminLabelInvoices.js
//
// Label invoices: the shipping labels we paid for a store, invoiced on to it
// once a month (Admin > Collective invoices > Labels).
//
// A store is in here when Merchants has a Label Price DPD or Label Price UPS
// for it. Its labels are the tracking numbers on its orders, each checked
// with Sendcloud: only a parcel in our own Sendcloud account is ours to
// invoice, and Sendcloud says which carrier it went with and whether it was
// cancelled. A label made before the store's Label Invoicing Start is never
// shown, and one already on an earlier label invoice is not shown again.
//
// Dario ticks the labels of a month and books them in one go: one Rompslomp
// sales invoice, dated the last day of that month, one line per label, on
// Verzendingen. A store outside the Netherlands gets reverse-charged VAT (0%,
// its VAT number on the invoice); a Dutch store gets 21%. Then a row in Label
// Invoices, which Open Payments reads until the store has paid.
//
// The invoice carries an api_reference made from the labels on it, and the
// Label Invoices row is found back by its Rompslomp id, so a run that dies
// halfway is finished by running it again rather than invoiced twice.

import crypto from "crypto";
import express from "express";

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const first = (value) => (Array.isArray(value) ? value[0] : value);
const round2 = (n) => Math.round(Number(n) * 100) / 100;

export const LABEL_INVOICES = "Label Invoices";
const ORDERS = "Unfulfilled Orders Log";

export class LabelInvoiceError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

/* ---------------- Rompslomp ---------------- */

const REVENUE = { accountId: 245273564, accountPath: "profit.revenue.verzendingen_custom" };

// Same VAT types as the store invoices (adminCollectiveInvoices.js).
export function labelVatPlan(storeCountry) {
  return text(storeCountry) === "Netherlands"
    ? { label: "VAT21", vatTypeId: 701184043, withVatNumber: false }
    : { label: "VAT0", vatTypeId: 775036437, withVatNumber: true };
}

/* ---------------- dates ---------------- */

const amsterdamDay = (value) => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(d);
};

export function lastDayOf(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text(month))) throw new LabelInvoiceError("Pick a month.", 400);
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

export function dueDate(date) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}

const dutchDay = (day) => (day ? day.split("-").reverse().join("-") : "");

// Sendcloud's "29-11-2026 10:58:10" (Amsterdam time) as 2026-11-29.
export function sendcloudDay(value) {
  const m = /^(\d{2})-(\d{2})-(\d{4})/.exec(text(value));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : "";
}

/* ---------------- tracking numbers ---------------- */

export const normTracking = (value) => text(value).replace(/\s+/g, "").toUpperCase();

// An order's Tracking Number can hold more than one, by comma or new line.
export function trackingsOf(value) {
  return [...new Set(text(value).split(/[,;\n]+/).map(normTracking).filter((t) => t.length >= 8))];
}

// The trackings an earlier label invoice already has: the first word of each line.
export function invoicedTrackings(rows) {
  const out = new Set();
  for (const row of rows || []) {
    for (const line of text(row.fields?.Trackings).split("\n")) {
      const tracking = normTracking(line.split(/\s/)[0]);
      if (tracking) out.add(tracking);
    }
  }
  return out;
}

/* ---------------- Sendcloud ---------------- */

const DEAD = ["Cancelled", "Cancellation requested", "Announcement failed", "Unknown status - check carrier track & trace page for more insights"];

export function createSendcloud({ publicKey, secretKey, fetchImpl = fetch }) {
  const configured = Boolean(text(publicKey) && text(secretKey));
  const auth = configured ? `Basic ${Buffer.from(`${text(publicKey)}:${text(secretKey)}`).toString("base64")}` : "";

  return {
    configured,
    // Our parcels with this tracking number (a label made again keeps none).
    async parcels(tracking) {
      if (!configured) throw new LabelInvoiceError("Label invoices need SENDCLOUD_PUBLIC_KEY and SENDCLOUD_SECRET_KEY on this service.", 503);
      const response = await fetchImpl(`https://panel.sendcloud.sc/api/v2/parcels?tracking_number=${encodeURIComponent(tracking)}`, {
        headers: { Authorization: auth, Accept: "application/json" },
        signal: AbortSignal.timeout(30_000)
      });
      if (response.status === 404) return [];
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new LabelInvoiceError(`Sendcloud said no (${response.status}) on ${tracking}.`, 502);
      return Array.isArray(data?.parcels) ? data.parcels : [];
    }
  };
}

// The parcel this label is: a live one before a cancelled one.
export function pickParcel(parcels, tracking) {
  const mine = (parcels || []).filter((p) => normTracking(p.tracking_number) === tracking);
  return mine.find((p) => !DEAD.includes(text(p.status?.message))) || mine[0] || null;
}

/* ---------------- bodies ---------------- */

export function labelReference(month, trackings) {
  const hash = crypto.createHash("sha1").update([...trackings].sort().join(",")).digest("hex").slice(0, 10);
  return `labels-${month}-${hash}`;
}

export function labelInvoiceBody({ plan, labels, contact, storeName, period, date, reference }) {
  return {
    sales_invoice: {
      date,
      due_date: dueDate(date),
      payment_method: "pay_transfer",
      description: `${storeName} shipping labels ${period}`,
      contact_id: contact.id,
      currency: "eur",
      currency_exchange_rate: "1.0",
      template_id: null,
      vat_number: plan.withVatNumber ? contact.vat_number || null : null,
      api_reference: reference,
      payment_reference: null,
      sale_type: "service",
      distance_sale: false,
      invoice_lines: labels.map((label) => ({
        description: `Shipping label ${label.carrier_name}`,
        extended_description: [label.tracking, label.order_refs, dutchDay(label.day)].filter(Boolean).join(" · "),
        price_per_unit: String(label.price),
        vat_rate: "",
        vat_type_id: plan.vatTypeId,
        quantity: "1.0",
        account_id: REVENUE.accountId,
        account_path: REVENUE.accountPath
      }))
    }
  };
}

// One line per label on the Label Invoices row; the tracking first, as
// invoicedTrackings reads it.
export const trackingLine = (label) => [label.tracking, label.carrier_name, `€${label.price.toFixed(2)}`, label.order_refs, dutchDay(label.day)].join("  ");

/*
 * The orders on a label as the store knows them: its own order number first,
 * ours after it. "#21653 (ORD-031129, ORD-031130), ORD-030924" - two of our
 * orders can be one of theirs, and an order without their number keeps ours.
 */
export function orderRefs(orders) {
  const groups = new Map();
  for (const o of orders || []) {
    const key = text(o.store_order) ? `#${text(o.store_order).replace(/^#/, "")}` : "";
    if (!groups.has(key)) groups.set(key, []);
    if (text(o.order_id)) groups.get(key).push(text(o.order_id));
  }
  const out = [];
  for (const [key, ids] of groups) {
    if (!key) out.push(...ids);
    else out.push(ids.length ? `${key} (${ids.join(", ")})` : key);
  }
  return out.join(", ");
}

export function pickContact(contacts, storeName) {
  const list = Array.isArray(contacts) ? contacts : [];
  const wanted = text(storeName).toLowerCase();
  const name = (c) => text(c?.company_name || c?.name).toLowerCase();
  return list.find((c) => name(c) === wanted) || list[0] || null;
}

const CARRIERS = { dpd: { name: "DPD", field: "Label Price DPD" }, ups: { name: "UPS", field: "Label Price UPS" } };

/* ---------------- the store ---------------- */

/*
 * deps:
 *   airtable   select, byIds, update, create (admin/adminRouter.js)
 *   rompslomp  createRompslomp (admin/externalSalesInvoicing.js)
 *   sendcloud  createSendcloud (above)
 *   today      () => "YYYY-MM-DD", Amsterdam
 */
export function createLabelInvoicesStore({ airtable, rompslomp, sendcloud, today = () => amsterdamDay(Date.now()), concurrency = 4 }) {
  async function selectAll(table, options) {
    const records = [];
    let offset = "";

    do {
      const page = await airtable.select(table, { ...options, pageSize: 100, offset });
      records.push(...page.records);
      offset = page.offset;
    } while (offset && records.length < 5000);

    return records;
  }

  async function labelStores() {
    const merchants = await selectAll("Merchants", {
      formula: `OR({Label Price DPD} > 0, {Label Price UPS} > 0)`,
      fields: ["Store Name", "Country", "Rompslomp Contact ID", "Label Price DPD", "Label Price UPS", "Label Invoicing Start"]
    });

    return merchants
      .map((m) => ({
        id: m.id,
        name: text(m.fields?.["Store Name"]),
        country: text(m.fields?.Country),
        contact_id: text(m.fields?.["Rompslomp Contact ID"]),
        start: text(m.fields?.["Label Invoicing Start"]).slice(0, 10),
        prices: { dpd: Number(m.fields?.["Label Price DPD"]) || 0, ups: Number(m.fields?.["Label Price UPS"]) || 0 }
      }))
      .filter((m) => m.name)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function invoicesOf(store) {
    const rows = await selectAll(LABEL_INVOICES, {
      fields: ["Invoice Number", "Store", "Invoice Date", "Period", "Labels", "Amount", "Payment Status", "Trackings", "Rompslomp Invoice ID"]
    });
    return rows.filter((r) => (r.fields?.Store || []).includes(store.id));
  }

  // Every tracking on the store's orders since its start, with the orders on it.
  async function orderTrackings(store) {
    const since = store.start ? `, IS_AFTER({Order Date}, DATEADD('${store.start}', -45, 'days'))` : "";
    const name = store.name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const records = await selectAll(ORDERS, {
      formula: `AND({Tracking Number} != '', FIND('${name}', ARRAYJOIN({Store Name}))${since})`,
      fields: ["Order ID", "Shopify Order Number", "Client", "Tracking Number", "Fulfillment Status"]
    });

    const byTracking = new Map();
    for (const r of records) {
      if (first(r.fields?.Client) !== store.id) continue;
      for (const tracking of trackingsOf(r.fields?.["Tracking Number"])) {
        if (!byTracking.has(tracking)) byTracking.set(tracking, []);
        byTracking.get(tracking).push({ id: r.id, order_id: text(r.fields?.["Order ID"]), store_order: text(r.fields?.["Shopify Order Number"]), status: text(r.fields?.["Fulfillment Status"]) });
      }
    }
    return byTracking;
  }

  async function lookUp(trackings) {
    const out = new Map();
    const queue = [...trackings];
    const worker = async () => {
      while (queue.length) {
        const tracking = queue.shift();
        out.set(tracking, pickParcel(await sendcloud.parcels(tracking), tracking));
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    return out;
  }

  /*
   * The store's labels up to the end of the month, not invoiced yet. Each
   * says whether it is ticked to begin with and why not.
   */
  async function labelsFor(store, month) {
    const until = lastDayOf(month);
    const done = invoicedTrackings(await invoicesOf(store));
    const byTracking = await orderTrackings(store);
    const open = [...byTracking.keys()].filter((t) => !done.has(t));
    const parcels = await lookUp(open);

    const labels = [];
    for (const tracking of open) {
      const parcel = parcels.get(tracking);
      const orders = byTracking.get(tracking);
      if (!parcel) continue; // not a label of ours: the store's, a supplier's, a marketplace's

      const day = sendcloudDay(parcel.date_created);
      if (!day || day > until) continue;
      if (store.start && day < store.start) continue;

      const code = text(parcel.carrier?.code).toLowerCase();
      const carrier = CARRIERS[code];
      const status = text(parcel.status?.message);
      const price = carrier ? round2(store.prices[code]) : 0;

      let blocked = "";
      let note = "";
      if (DEAD.includes(status)) blocked = `Label ${status.toLowerCase()} at Sendcloud`;
      else if (!carrier) blocked = `No label price for ${text(parcel.carrier?.code) || "this carrier"}`;
      else if (!(price > 0)) blocked = `No Label Price ${carrier.name} in Merchants`;

      const cancelled = orders.filter((o) => o.status === "Cancelled");
      if (!blocked && cancelled.length === orders.length) note = "Order cancelled, parcel went out anyway";

      labels.push({
        tracking,
        day,
        carrier: code,
        carrier_name: carrier?.name || text(parcel.carrier?.code).toUpperCase(),
        service: text(parcel.shipment?.name),
        status,
        orders: orders.map((o) => o.order_id).filter(Boolean),
        order_refs: orderRefs(orders),
        order_statuses: [...new Set(orders.map((o) => o.status).filter(Boolean))],
        price,
        blocked,
        note,
        ticked: !blocked && !note
      });
    }

    labels.sort((a, b) => a.day.localeCompare(b.day) || a.tracking.localeCompare(b.tracking));
    return labels;
  }

  async function list({ store: storeId = "", month = "" } = {}) {
    const stores = await labelStores();
    const store = stores.find((s) => s.id === text(storeId)) || stores[0] || null;
    if (!store) return { stores, store: null, labels: [], invoices: [] };

    const invoices = (await invoicesOf(store))
      .map((r) => ({
        id: r.id,
        number: text(r.fields?.["Invoice Number"]),
        date: text(r.fields?.["Invoice Date"]),
        period: text(r.fields?.Period),
        labels: Number(r.fields?.Labels) || 0,
        amount: round2(Number(r.fields?.Amount) || 0),
        status: text(r.fields?.["Payment Status"]),
        rompslomp_id: text(r.fields?.["Rompslomp Invoice ID"])
      }))
      .sort((a, b) => b.date.localeCompare(a.date));

    if (!text(month)) return { stores, store, labels: [], invoices, configured: sendcloud.configured };
    return { stores, store, month, labels: await labelsFor(store, month), invoices, configured: sendcloud.configured };
  }

  async function contactFor(store) {
    if (store.contact_id) {
      const contact = await rompslomp.getContact(store.contact_id).catch(() => null);
      if (contact) return contact;
    }

    const contact = pickContact(await rompslomp.searchContacts(store.name), store.name);
    if (!contact) throw new LabelInvoiceError(`No Rompslomp customer found for "${store.name}". Make the contact in Rompslomp first.`);

    await airtable.update("Merchants", store.id, { "Rompslomp Contact ID": String(contact.id) });
    return contact;
  }

  /*
   * Invoice the ticked labels of one store for a month.
   */
  async function book({ store: storeId, month, trackings }) {
    const until = lastDayOf(month);
    const wanted = [...new Set((Array.isArray(trackings) ? trackings : []).map(normTracking).filter(Boolean))];

    if (!wanted.length) throw new LabelInvoiceError("Tick at least one label.", 400);
    if (wanted.length > 300) throw new LabelInvoiceError("Invoice at most 300 labels at once.", 400);
    if (!rompslomp?.configured) throw new LabelInvoiceError("Invoicing needs ROMPSLOMP_API_TOKEN on this service.", 503);

    const store = (await labelStores()).find((s) => s.id === text(storeId));
    if (!store) throw new LabelInvoiceError("That store has no label prices in Merchants.", 400);

    // Checked again now, against Sendcloud and the earlier invoices.
    const available = new Map((await labelsFor(store, month)).map((l) => [l.tracking, l]));
    const labels = [];
    for (const tracking of wanted) {
      const label = available.get(tracking);
      if (!label) throw new LabelInvoiceError(`${tracking} is not open for ${store.name} in this month anymore. Refresh the list.`);
      if (label.blocked) throw new LabelInvoiceError(`${tracking}: ${label.blocked}.`);
      labels.push(label);
    }

    const plan = labelVatPlan(store.country);
    const contact = await contactFor(store);
    const firstDay = labels.map((l) => l.day).sort()[0];
    const period = `${dutchDay(firstDay)} – ${dutchDay(until)}`;
    const date = until < today() ? until : today();
    const reference = labelReference(month, labels.map((l) => l.tracking));
    const totalExcl = round2(labels.reduce((sum, l) => sum + l.price, 0));

    let invoice = await rompslomp.findInvoice(reference);
    if (!invoice) {
      invoice = await rompslomp.createInvoice(labelInvoiceBody({ plan, labels, contact, storeName: store.name, period, date, reference }));
    }
    if (invoice.status !== "published" || !invoice.invoice_number) invoice = await rompslomp.publishInvoice(invoice.id);

    const invoiceId = String(invoice.id);
    const invoiceNumber = text(invoice.invoice_number);
    const amount = Number.isFinite(Number(invoice.price_with_vat)) ? round2(invoice.price_with_vat) : totalExcl;

    const notes = [];
    const expected = plan.label === "VAT21" ? round2(totalExcl * 1.21) : totalExcl;
    if (Math.abs(amount - expected) > 0.05) notes.push(`${invoiceNumber} came out at €${amount.toFixed(2)}, the labels add up to €${expected.toFixed(2)}. Check it in Rompslomp.`);

    // The row Open Payments reads. Found back by its Rompslomp id on a rerun.
    const existing = (await invoicesOf(store)).find((r) => text(r.fields?.["Rompslomp Invoice ID"]) === invoiceId);
    const fields = {
      "Invoice Number": invoiceNumber,
      Store: [store.id],
      "Invoice Date": text(invoice.date) || date,
      Period: period,
      Labels: labels.length,
      "Amount Excl. VAT": totalExcl,
      Amount: amount,
      Trackings: labels.map(trackingLine).join("\n"),
      "Order IDs": [...new Set(labels.flatMap((l) => l.orders))].join(", "),
      "Rompslomp Invoice ID": invoiceId
    };

    const row = existing
      ? await airtable.update(LABEL_INVOICES, existing.id, fields)
      : await airtable.create(LABEL_INVOICES, { ...fields, "Payment Status": "Open" });

    return {
      store: store.name,
      month,
      period,
      invoice_number: invoiceNumber,
      invoice_id: invoiceId,
      vat: plan.label,
      count: labels.length,
      total_excl: totalExcl,
      amount,
      record_id: row?.id || existing?.id || "",
      by_carrier: Object.fromEntries(Object.keys(CARRIERS).map((c) => [CARRIERS[c].name, labels.filter((l) => l.carrier === c).length])),
      notes
    };
  }

  // The PDF of one of this table's invoices, for Dario to send on.
  async function pdf(recordId) {
    if (!/^rec[A-Za-z0-9]{14}$/.test(text(recordId))) throw new LabelInvoiceError("Unknown label invoice.", 404);
    const found = await airtable.byIds(LABEL_INVOICES, [recordId], ["Invoice Number", "Rompslomp Invoice ID"]);
    const row = found.get(recordId);
    if (!row || !text(row["Rompslomp Invoice ID"])) throw new LabelInvoiceError("Unknown label invoice.", 404);
    return { filename: `Invoice ${text(row["Invoice Number"]) || recordId}.pdf`, pdf: await rompslomp.pdf(text(row["Rompslomp Invoice ID"])) };
  }

  return { list, book, pdf };
}

export function mountLabelInvoices(router, { store, audit }) {
  const send = (res, err) => {
    const status = Number(err?.status) || 500;
    if (status >= 500) console.error("[admin label invoices]", err.message);
    res.status(status).json({ error: err instanceof LabelInvoiceError || status < 500 || /Rompslomp|Sendcloud|Invoicing/.test(err.message) ? err.message : `Label invoices failed: ${err.message}` });
  };

  router.get("/api/admin/label-invoices", async (req, res) => {
    try {
      res.json(await store.list({ store: text(req.query.store), month: text(req.query.month) }));
    } catch (err) {
      send(res, err);
    }
  });

  router.post("/api/admin/label-invoices/book", express.json({ limit: "50kb" }), async (req, res) => {
    try {
      const result = await store.book({ store: text(req.body?.store), month: text(req.body?.month), trackings: req.body?.trackings });
      await audit.record({
        actor: req.admin,
        action: "label_invoice_booked",
        source: "label_invoices",
        recordId: result.record_id,
        label: `${result.store} ${result.invoice_number}`,
        details: { period: result.period, count: result.count, total_excl: result.total_excl, amount: result.amount, vat: result.vat }
      }).catch(() => {});
      res.json(result);
    } catch (err) {
      send(res, err);
    }
  });

  router.get("/api/admin/label-invoices/:id/pdf", async (req, res) => {
    try {
      const { filename, pdf } = await store.pdf(text(req.params.id));
      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `inline; filename="${filename.replace(/"/g, "")}"`);
      res.send(pdf);
    } catch (err) {
      send(res, err);
    }
  });
}
