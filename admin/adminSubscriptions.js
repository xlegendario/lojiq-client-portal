// admin/adminSubscriptions.js
//
// Subscriptions: what a store pays us every month for a service (Autobid,
// Autopricing), invoiced by itself (Admin > Subscriptions).
//
// Two Airtable tables. Subscriptions holds the agreement: store, service,
// price excl. VAT, invoice day, start date, status. Subscription Invoices
// holds one row per invoice; Open Payments and Earnings read that table.
//
// Once an hour every active subscription is looked at. On its invoice day it
// gets a row for that calendar month. The first invoice of a subscription
// stays a Draft until someone approves it here; approving turns on Auto Send,
// and from then on the months are invoiced in Rompslomp and mailed unasked.
//
// What keeps a month from being invoiced twice: one row per subscription and
// month, looked up before it is made, and an api_reference on the Rompslomp
// invoice that is looked up before that is made. A run that dies halfway is
// finished by the next one.
//
// Only the last LOOKBACK_DAYS are ever caught up on. A service that was down
// over the invoice day still invoices; a subscription entered with an old
// start date does not suddenly bill months nobody asked for.

import express from "express";
import fs from "node:fs";

import { dueDate, labelVatPlan, lastDayOf, pickContact } from "./adminLabelInvoices.js";

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const first = (value) => (Array.isArray(value) ? value[0] : value);
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const isRecord = (id) => /^rec[A-Za-z0-9]{14}$/.test(text(id));
const isDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(text(value)) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));
const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

export const SUBSCRIPTIONS = "Subscriptions";
export const SUBSCRIPTION_INVOICES = "Subscription Invoices";
export const LOOKBACK_DAYS = 7;

// What the form offers. Any other service can be typed in; the prices are a
// starting point and can be changed per store.
export const SERVICES = [
  { name: "StockX/GOAT Autobid service", price: 349.95 },
  { name: "Autopricing Weekly", price: 79 },
  { name: "Autopricing Advanced", price: 179 },
  { name: "Autopricing Pro", price: 289 }
];

export class SubscriptionError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

/* ---------------- dates ---------------- */

const amsterdamDay = (value) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(new Date(value));

const shiftDay = (day, days) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

// "2027-02" and day 31 -> 2027-02-28: 31 means the last day of the month.
export function invoiceDateIn(month, invoiceDay) {
  const last = lastDayOf(month);
  const day = Math.min(Math.max(1, Math.round(Number(invoiceDay)) || 1), Number(last.slice(8)));
  return `${month}-${String(day).padStart(2, "0")}`;
}

export const monthName = (month) =>
  new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-15T12:00:00Z`));

const nextMonth = (month) => shiftDay(lastDayOf(month), 1).slice(0, 7);

/*
 * The invoice dates that are due now: this month's or last month's, not in
 * the future, no more than LOOKBACK_DAYS ago and not before the subscription
 * started (or was resumed).
 */
export function dueMonths({ invoiceDay, from, today }) {
  const thisMonth = today.slice(0, 7);
  const lastMonth = shiftDay(`${thisMonth}-01`, -1).slice(0, 7);
  const oldest = shiftDay(today, -LOOKBACK_DAYS);

  return [lastMonth, thisMonth]
    .map((month) => ({ month, date: invoiceDateIn(month, invoiceDay) }))
    .filter(({ date }) => date <= today && date >= oldest && date >= from);
}

export function nextInvoiceDate({ status, invoiceDay, from, today, taken }) {
  if (status !== "Active") return "";
  const start = from > today ? from : today;
  const waiting = dueMonths({ invoiceDay, from, today }).find(({ month }) => !taken.has(month));
  if (waiting) return waiting.date;

  let month = start.slice(0, 7);
  for (let i = 0; i < 24; i += 1) {
    const date = invoiceDateIn(month, invoiceDay);
    if (date >= start && !taken.has(month)) return date;
    month = nextMonth(month);
  }
  return "";
}

/* ---------------- the Rompslomp invoice and the mail ---------------- */

export const referenceOf = (invoice) =>
  invoice.one_off || !invoice.subscription_id || !invoice.month
    ? `subscription-invoice-${invoice.id}`
    : `subscription-${invoice.subscription_id}-${invoice.month}`;

export function subscriptionInvoiceBody({ plan, invoice, contact, storeName, reference, today }) {
  return {
    sales_invoice: {
      date: invoice.date,
      // Seven days from when the store gets it, not from a date already past.
      due_date: dueDate(invoice.date > today ? invoice.date : today),
      payment_method: "pay_transfer",
      description: `${storeName} ${invoice.service} ${invoice.period}`,
      contact_id: contact.id,
      currency: "eur",
      currency_exchange_rate: "1.0",
      template_id: null,
      vat_number: plan.withVatNumber ? contact.vat_number || null : null,
      api_reference: reference,
      payment_reference: null,
      sale_type: "service",
      distance_sale: false,
      invoice_lines: [
        {
          description: invoice.service,
          extended_description: invoice.period,
          price_per_unit: String(invoice.amount_excl),
          vat_rate: "",
          vat_type_id: plan.vatTypeId,
          quantity: "1.0",
          // Rompslomp's general revenue account, as the earlier Lojiq
          // subscription invoices were booked.
          account_id: null,
          account_path: null
        }
      ]
    }
  };
}

const escapeHtml = (value) => text(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const euro = (n) => `€${round2(n).toFixed(2)}`;

export function invoiceMail({ invoice, storeName, dueOn }) {
  const lines = [
    `Hi ${storeName},`,
    `Please find attached invoice ${invoice.number} for ${invoice.service} (${invoice.period}).`,
    `Amount: ${euro(invoice.amount)}${dueOn ? `, due on ${dueOn.split("-").reverse().join("-")}` : ""}.`,
    `Please mention ${invoice.number} with your payment.`,
    "Kind regards,\nKickz Caviar / Lojiq"
  ];
  return {
    subject: `Invoice ${invoice.number} - ${invoice.service} (${invoice.period})`,
    text: lines.join("\n\n"),
    html: lines.map((line) => `<p>${escapeHtml(line).replace(/\n/g, "<br>")}</p>`).join("")
  };
}

/* ---------------- the store ---------------- */

const SUBSCRIPTION_FIELDS = ["Name", "Store", "Service", "Price Excl. VAT", "Invoice Day", "Start Date", "Invoice From", "Status", "Auto Send?", "Notes"];
const INVOICE_FIELDS = ["Invoice Number", "Store", "Subscription", "Service", "Month", "Period", "One-off?", "Invoice Date", "Amount Excl. VAT", "Amount",
  "Payment Status", "Paid At", "Rompslomp Invoice ID", "Mail Status", "Mailed To", "Mailed At", "Mail Error"];

/*
 * deps:
 *   airtable   select, byIds, update, create (admin/adminRouter.js)
 *   rompslomp  createRompslomp (admin/externalSalesInvoicing.js)
 *   sendMail   ({ to, from, replyTo, subject, text, html, attachments })
 *   today      () => "YYYY-MM-DD", Amsterdam
 */
export function createSubscriptionsStore({ airtable, rompslomp, sendMail = null, mailFrom = "", replyTo = "", today = () => amsterdamDay(Date.now()), now = () => new Date() }) {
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

  // One write at a time in this process: the hourly run and a click on
  // Approve must not both make the same invoice.
  let chain = Promise.resolve();
  const oneAtATime = (work) => {
    const result = chain.then(work);
    chain = result.catch(() => {});
    return result;
  };

  async function merchants() {
    const rows = await selectAll("Merchants", { fields: ["Store Name", "Country", "Rompslomp Contact ID", "Invoice Email", "Active?"] });
    return new Map(rows.map((m) => [m.id, {
      id: m.id,
      name: text(m.fields?.["Store Name"]),
      country: text(m.fields?.Country),
      contact_id: text(m.fields?.["Rompslomp Contact ID"]),
      email: text(m.fields?.["Invoice Email"]),
      active: Boolean(m.fields?.["Active?"])
    }]));
  }

  const subscriptionOf = (r) => {
    const f = r.fields || {};
    const start = text(f["Start Date"]).slice(0, 10);
    return {
      id: r.id,
      store_id: text(first(f.Store)),
      service: text(f.Service),
      price: round2(f["Price Excl. VAT"] || 0),
      invoice_day: Number(f["Invoice Day"]) || 1,
      start,
      from: text(f["Invoice From"]).slice(0, 10) || start,
      status: text(f.Status) || "Active",
      auto: Boolean(f["Auto Send?"]),
      notes: text(f.Notes)
    };
  };

  const invoiceOf = (r) => {
    const f = r.fields || {};
    return {
      id: r.id,
      number: text(f["Invoice Number"]),
      store_id: text(first(f.Store)),
      subscription_id: text(first(f.Subscription)),
      service: text(f.Service),
      month: text(f.Month),
      period: text(f.Period),
      one_off: Boolean(f["One-off?"]),
      date: text(f["Invoice Date"]).slice(0, 10),
      amount_excl: round2(f["Amount Excl. VAT"] || 0),
      amount: round2(f.Amount || 0),
      status: text(f["Payment Status"]),
      paid_at: text(f["Paid At"]),
      rompslomp_id: text(f["Rompslomp Invoice ID"]),
      mail: text(f["Mail Status"]),
      mailed_to: text(f["Mailed To"]),
      mail_error: text(f["Mail Error"])
    };
  };

  const readSubscriptions = async () => (await selectAll(SUBSCRIPTIONS, { fields: SUBSCRIPTION_FIELDS })).map(subscriptionOf);
  const readInvoices = async () => (await selectAll(SUBSCRIPTION_INVOICES, { fields: INVOICE_FIELDS })).map(invoiceOf);

  // Months a subscription already has a row for. Skipped months count: that
  // is what skipping means.
  const takenBy = (subscriptionId, invoices) =>
    new Set(invoices.filter((i) => i.subscription_id === subscriptionId && !i.one_off).map((i) => i.month));

  const withVat = (excl, country) => round2(labelVatPlan(country).label === "VAT21" ? excl * 1.21 : excl);

  async function list() {
    const [stores, subscriptions, invoices] = await Promise.all([merchants(), readSubscriptions(), readInvoices()]);
    const nameOf = (id) => stores.get(id)?.name || "Unknown store";
    const day = today();

    const rows = subscriptions
      .map((s) => ({
        ...s,
        store: nameOf(s.store_id),
        email: stores.get(s.store_id)?.email || "",
        next: nextInvoiceDate({ status: s.status, invoiceDay: s.invoice_day, from: s.from, today: day, taken: takenBy(s.id, invoices) })
      }))
      .sort((a, b) => (a.status === "Active" ? 0 : 1) - (b.status === "Active" ? 0 : 1) || a.store.localeCompare(b.store));

    const order = { Draft: 0, Open: 1 };
    return {
      today: day,
      services: SERVICES,
      stores: [...stores.values()]
        .filter((s) => s.name && s.active)
        .map((s) => ({ id: s.id, name: s.name, vat: labelVatPlan(s.country).label === "VAT21", email: s.email }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      subscriptions: rows,
      invoices: invoices
        .map((i) => ({ ...i, store: nameOf(i.store_id), email: stores.get(i.store_id)?.email || "" }))
        .sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2) || b.date.localeCompare(a.date)),
      totals: {
        monthly: round2(rows.filter((s) => s.status === "Active").reduce((sum, s) => sum + s.price, 0)),
        active: rows.filter((s) => s.status === "Active").length,
        drafts: invoices.filter((i) => i.status === "Draft").length,
        open: round2(invoices.filter((i) => i.status === "Open").reduce((sum, i) => sum + i.amount, 0))
      }
    };
  }

  /* ----- the agreement ----- */

  function cleanSubscription(input, { partial = false } = {}) {
    const out = {};
    const has = (key) => !partial || input?.[key] !== undefined;

    if (has("service")) {
      out.service = text(input?.service);
      if (!out.service || out.service.length > 120) throw new SubscriptionError("Fill in the service.", 400);
    }
    if (has("price")) {
      out.price = round2(input?.price);
      if (!(out.price > 0) || out.price > 50_000) throw new SubscriptionError("Fill in a price excl. VAT.", 400);
    }
    if (has("invoice_day")) {
      out.invoice_day = Number(input?.invoice_day);
      if (!Number.isInteger(out.invoice_day) || out.invoice_day < 1 || out.invoice_day > 31) throw new SubscriptionError("The invoice day is 1 to 31.", 400);
    }
    if (has("start")) {
      out.start = text(input?.start);
      if (!isDay(out.start)) throw new SubscriptionError("Pick a start date.", 400);
    }
    if (input?.notes !== undefined) out.notes = text(input.notes).slice(0, 2000);
    return out;
  }

  async function storeOf(storeId) {
    const store = isRecord(storeId) ? (await merchants()).get(text(storeId)) : null;
    if (!store) throw new SubscriptionError("Pick a store.", 400);
    return store;
  }

  async function one(table, id, fields, map, what) {
    const found = isRecord(id) ? await airtable.byIds(table, [text(id)], fields) : new Map();
    if (!found.has(text(id))) throw new SubscriptionError(`That ${what} no longer exists. Refresh the page.`, 404);
    return map({ id: text(id), fields: found.get(text(id)) });
  }

  const oneSubscription = (id) => one(SUBSCRIPTIONS, id, SUBSCRIPTION_FIELDS, subscriptionOf, "subscription");
  const oneInvoice = (id) => one(SUBSCRIPTION_INVOICES, id, INVOICE_FIELDS, invoiceOf, "invoice");

  async function add(input) {
    const s = cleanSubscription(input);
    const store = await storeOf(input?.store);

    const double = (await readSubscriptions()).find((x) => x.store_id === store.id && x.service === s.service && x.status !== "Stopped");
    if (double) throw new SubscriptionError(`${store.name} already has ${s.service}.`);

    const row = await airtable.create(SUBSCRIPTIONS, {
      Name: `${store.name} - ${s.service}`,
      Store: [store.id],
      Service: s.service,
      "Price Excl. VAT": s.price,
      "Invoice Day": s.invoice_day,
      "Start Date": s.start,
      "Invoice From": s.start,
      Status: "Active",
      ...(s.notes ? { Notes: s.notes } : {})
    });
    return { id: row.id, store: store.name, service: s.service, price: s.price };
  }

  async function edit(id, input) {
    const current = await oneSubscription(id);
    const s = cleanSubscription(input, { partial: true });
    const status = text(input?.status);
    if (status && !["Active", "Paused", "Stopped"].includes(status)) throw new SubscriptionError("Unknown status.", 400);

    const fields = {};
    if (s.service !== undefined && s.service !== current.service) {
      fields.Service = s.service;
      fields.Name = `${(await storeOf(current.store_id)).name} - ${s.service}`;
    }
    if (s.price !== undefined) fields["Price Excl. VAT"] = s.price;
    if (s.invoice_day !== undefined) fields["Invoice Day"] = s.invoice_day;
    if (s.notes !== undefined) fields.Notes = s.notes;
    if (s.start !== undefined && s.start !== current.start) {
      fields["Start Date"] = s.start;
      fields["Invoice From"] = s.start;
    }
    if (status && status !== current.status) {
      fields.Status = status;
      // Resumed: the invoice days that passed while it stood still are not billed.
      if (status === "Active") fields["Invoice From"] = today();
    }
    if (Object.keys(fields).length) await airtable.update(SUBSCRIPTIONS, current.id, fields);
    return { id: current.id, service: s.service ?? current.service, changed: Object.keys(fields) };
  }

  /* ----- the invoices ----- */

  async function addOneOff(input) {
    const store = await storeOf(input?.store);
    const { service, price } = cleanSubscription({ ...input, invoice_day: 1, start: today() });
    const period = text(input?.period).slice(0, 120);
    const date = text(input?.date);
    if (!period) throw new SubscriptionError("Fill in what period it is for.", 400);
    if (!isDay(date) || date > today()) throw new SubscriptionError("Pick an invoice date, today or earlier.", 400);

    const row = await airtable.create(SUBSCRIPTION_INVOICES, {
      Store: [store.id],
      Service: service,
      Month: date.slice(0, 7),
      Period: period,
      "One-off?": true,
      "Invoice Date": date,
      "Amount Excl. VAT": price,
      Amount: withVat(price, store.country),
      "Payment Status": "Draft"
    });
    return { id: row.id, store: store.name, service, period };
  }

  async function contactFor(store) {
    if (store.contact_id) {
      const contact = await rompslomp.getContact(store.contact_id).catch(() => null);
      if (contact) return contact;
    }
    const contact = pickContact(await rompslomp.searchContacts(store.name), store.name);
    if (!contact) throw new SubscriptionError(`No Rompslomp customer found for "${store.name}". Make the contact in Rompslomp first.`);
    await airtable.update("Merchants", store.id, { "Rompslomp Contact ID": String(contact.id) });
    return contact;
  }

  // A draft to a definitive Rompslomp invoice. Found back before it is made.
  async function book(invoice, store) {
    if (!rompslomp?.configured) throw new SubscriptionError("Invoicing needs ROMPSLOMP_API_TOKEN on this service.", 503);

    const reference = referenceOf(invoice);
    let made = null;
    if (invoice.rompslomp_id) {
      // Only a draft that is really gone is made again; any other failure stops here.
      made = await rompslomp.getInvoice(invoice.rompslomp_id).catch((err) => {
        if (/\(404\)/.test(err.message)) return null;
        throw err;
      });
    }
    made ||= await rompslomp.findInvoice(reference);

    if (!made) {
      const plan = labelVatPlan(store.country);
      const contact = await contactFor(store);
      if (plan.withVatNumber && !text(contact.vat_number)) {
        throw new SubscriptionError(`${store.name} has no VAT number in Rompslomp, and an invoice without VAT needs one.`);
      }
      made = await rompslomp.createInvoice(subscriptionInvoiceBody({ plan, invoice, contact, storeName: store.name, reference, today: today() }));
    }

    const byHand = made.status === "published" && Boolean(invoice.rompslomp_id);
    if (made.status !== "published" || !made.invoice_number) made = await rompslomp.publishInvoice(made.id);

    const amount = Number(made.price_with_vat);
    const fields = {
      "Invoice Number": text(made.invoice_number),
      "Invoice Date": text(made.date).slice(0, 10) || invoice.date,
      Amount: Number.isFinite(amount) && amount > 0 ? round2(amount) : withVat(invoice.amount_excl, store.country),
      "Rompslomp Invoice ID": String(made.id),
      "Payment Status": "Open",
      // Made definitive in Rompslomp by hand: it went out from there.
      "Mail Status": byHand ? "Not mailed" : "To send"
    };
    await airtable.update(SUBSCRIPTION_INVOICES, invoice.id, fields);

    return {
      ...invoice,
      number: fields["Invoice Number"],
      date: fields["Invoice Date"],
      amount: fields.Amount,
      rompslomp_id: fields["Rompslomp Invoice ID"],
      status: "Open",
      mail: fields["Mail Status"],
      due: text(made.due_date).slice(0, 10)
    };
  }

  // Mail an invoice. Never throws: the invoice stands, and the reason it did
  // not go out is on its row and tried again on the next run.
  async function mail(invoice, store) {
    try {
      if (!sendMail || !mailFrom) throw new Error("Mail is not configured on this service.");
      if (!EMAIL.test(store.email)) throw new Error(`No valid Invoice Email in Merchants for ${store.name}.`);

      const due = invoice.due || text((await rompslomp.getInvoice(invoice.rompslomp_id))?.due_date).slice(0, 10);
      const pdf = await rompslomp.pdf(invoice.rompslomp_id);
      await sendMail({
        to: store.email,
        from: { email: mailFrom, name: "Kickz Caviar" },
        replyTo,
        ...invoiceMail({ invoice, storeName: store.name, dueOn: due }),
        attachments: [{ content: Buffer.from(pdf).toString("base64"), filename: `Invoice ${invoice.number}.pdf`, type: "application/pdf", disposition: "attachment" }]
      });
    } catch (err) {
      await airtable.update(SUBSCRIPTION_INVOICES, invoice.id, { "Mail Status": "Failed", "Mail Error": err.message.slice(0, 500) });
      return { sent: false, error: err.message };
    }

    await airtable.update(SUBSCRIPTION_INVOICES, invoice.id, { "Mail Status": "Sent", "Mailed To": store.email, "Mailed At": now().toISOString(), "Mail Error": "" });
    return { sent: true, to: store.email };
  }

  function approve(id) {
    return oneAtATime(async () => {
      const invoice = await oneInvoice(id);
      if (invoice.status !== "Draft") throw new SubscriptionError("This invoice is not a draft anymore. Refresh the page.");

      const store = await storeOf(invoice.store_id);
      const booked = await book(invoice, store);
      const sent = booked.mail === "To send" ? await mail(booked, store) : null;

      // The first month is approved: the next ones go by themselves.
      if (invoice.subscription_id && !invoice.one_off) await airtable.update(SUBSCRIPTIONS, invoice.subscription_id, { "Auto Send?": true });

      return { id, store: store.name, invoice_number: booked.number, amount: booked.amount, period: booked.period, by_hand: !sent, mailed_to: sent?.to || "", mail_error: sent?.error || "" };
    });
  }

  // Not this month. The row stays, so the month is not made again.
  function skip(id) {
    return oneAtATime(async () => {
      const invoice = await oneInvoice(id);
      if (invoice.status !== "Draft") throw new SubscriptionError("Only a draft can be skipped. A booked invoice is credited in Rompslomp.");
      await airtable.update(SUBSCRIPTION_INVOICES, invoice.id, { "Payment Status": "Cancelled" });
      return { id, period: invoice.period, rompslomp_draft: Boolean(invoice.rompslomp_id) };
    });
  }

  function mailAgain(id) {
    return oneAtATime(async () => {
      const invoice = await oneInvoice(id);
      if (!["Open", "Paid"].includes(invoice.status)) throw new SubscriptionError("Approve this invoice first.");
      const store = await storeOf(invoice.store_id);
      const sent = await mail(invoice, store);
      if (!sent.sent) throw new SubscriptionError(sent.error);
      return { id, store: store.name, invoice_number: invoice.number, mailed_to: sent.to };
    });
  }

  /*
   * The hourly run. Makes the month's rows, invoices and mails the ones that
   * may go by themselves, and retries a mail that failed.
   */
  function run() {
    return oneAtATime(async () => {
      const out = { made: [], invoiced: [], mailed: [], errors: [] };
      const [stores, subscriptions, invoices] = await Promise.all([merchants(), readSubscriptions(), readInvoices()]);
      const day = today();

      for (const s of subscriptions) {
        if (s.status !== "Active" || !s.from || !(s.price > 0)) continue;
        const store = stores.get(s.store_id);
        if (!store) continue;
        const taken = takenBy(s.id, invoices);

        for (const { month, date } of dueMonths({ invoiceDay: s.invoice_day, from: s.from, today: day })) {
          if (taken.has(month)) continue;
          try {
            const fields = {
              Store: [store.id],
              Subscription: [s.id],
              Service: s.service,
              Month: month,
              Period: monthName(month),
              "Invoice Date": date,
              "Amount Excl. VAT": s.price,
              Amount: withVat(s.price, store.country),
              "Payment Status": "Draft"
            };
            const row = await airtable.create(SUBSCRIPTION_INVOICES, fields);
            invoices.push(invoiceOf({ id: row.id, fields }));
            out.made.push(`${store.name} ${s.service} ${month}`);
          } catch (err) {
            out.errors.push(`${store.name} ${month}: ${err.message}`);
          }
        }
      }

      const auto = new Set(subscriptions.filter((s) => s.auto && s.status === "Active").map((s) => s.id));

      for (const invoice of invoices) {
        const store = stores.get(invoice.store_id);
        if (!store) continue;
        let current = invoice;

        try {
          if (invoice.status === "Draft" && !invoice.one_off && auto.has(invoice.subscription_id)) {
            current = await book(invoice, store);
            out.invoiced.push(`${store.name} ${current.number}`);
          } else if (invoice.status === "Draft" && invoice.rompslomp_id) {
            // Made definitive in Rompslomp itself instead of here.
            const there = await rompslomp.getInvoice(invoice.rompslomp_id);
            if (there?.status === "published") {
              current = await book(invoice, store);
              out.invoiced.push(`${store.name} ${current.number} (in Rompslomp)`);
              if (invoice.subscription_id && !invoice.one_off) await airtable.update(SUBSCRIPTIONS, invoice.subscription_id, { "Auto Send?": true });
            }
          }

          if (current.status === "Open" && ["To send", "Failed"].includes(current.mail)) {
            const sent = await mail(current, store);
            if (sent.sent) out.mailed.push(`${current.number} to ${store.name}`);
            else out.errors.push(`${current.number}: ${sent.error}`);
          }
        } catch (err) {
          out.errors.push(`${store.name} ${invoice.period}: ${err.message}`);
        }
      }

      return out;
    });
  }

  async function pdf(id) {
    const invoice = await oneInvoice(id);
    if (!invoice.rompslomp_id) throw new SubscriptionError("This draft has no PDF yet; it is made when you approve it.", 404);
    return { filename: `Invoice ${invoice.number || "draft"}.pdf`, pdf: await rompslomp.pdf(invoice.rompslomp_id) };
  }

  return { list, add, edit, addOneOff, approve, skip, mailAgain, run, pdf };
}

/* ---------------- the routes ---------------- */

export function mountSubscriptions(router, { store, audit, pageFile }) {
  const page = pageFile && fs.existsSync(pageFile) ? fs.readFileSync(pageFile, "utf8") : "";
  const json = express.json({ limit: "50kb" });

  router.get(["/admin/subscriptions", "/admin/subscriptions/"], (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.type("html").send(page);
  });

  const send = (res, err) => {
    const status = Number(err?.status) || 500;
    if (status >= 500) console.error("[admin subscriptions]", err.message);
    res.status(status).json({ error: err.message || "Subscriptions failed." });
  };

  // One handler for everything that writes: do it, then log who did.
  const write = (path, action, work, describe) => router.post(path, json, async (req, res) => {
    try {
      const result = await work(req);
      await audit.record({ actor: req.admin, action, source: "subscriptions", recordId: result.id, label: describe(result), details: result }).catch(() => {});
      res.json(result);
    } catch (err) {
      send(res, err);
    }
  });

  router.get("/api/admin/subscriptions", async (req, res) => {
    try {
      res.json(await store.list());
    } catch (err) {
      send(res, err);
    }
  });

  write("/api/admin/subscriptions", "subscription_added", (req) => store.add(req.body), (r) => `${r.store} ${r.service}`);
  write("/api/admin/subscriptions/one-off", "subscription_one_off_added", (req) => store.addOneOff(req.body), (r) => `${r.store} ${r.period}`);
  write("/api/admin/subscriptions/:id", "subscription_changed", (req) => store.edit(req.params.id, req.body), (r) => r.service);
  write("/api/admin/subscription-invoices/:id/approve", "subscription_invoice_approved", (req) => store.approve(req.params.id), (r) => `${r.store} ${r.invoice_number}`);
  write("/api/admin/subscription-invoices/:id/skip", "subscription_invoice_skipped", (req) => store.skip(req.params.id), (r) => r.period);
  write("/api/admin/subscription-invoices/:id/mail", "subscription_invoice_mailed", (req) => store.mailAgain(req.params.id), (r) => `${r.store} ${r.invoice_number}`);

  router.get("/api/admin/subscription-invoices/:id/pdf", async (req, res) => {
    try {
      const { filename, pdf } = await store.pdf(req.params.id);
      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `inline; filename="${filename.replace(/"/g, "")}"`);
      res.send(pdf);
    } catch (err) {
      send(res, err);
    }
  });
}
