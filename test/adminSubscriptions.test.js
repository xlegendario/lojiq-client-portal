import test from "node:test";
import assert from "node:assert/strict";

import { createSubscriptionsStore, dueMonths, invoiceDateIn, nextInvoiceDate } from "../admin/adminSubscriptions.js";
import { loadOpenPayments, markPaidByBankTransfer } from "../admin/adminPayments.js";
import { createEarningsStore } from "../admin/adminEarnings.js";

const NL = "recSTORENL0000001";
const PL = "recSTOREPL0000001";

function world({ today = "2026-12-31", mailFails = false, stores } = {}) {
  const tables = {
    Merchants: stores || [
      { id: NL, fields: { "Store Name": "Dutch Store", Country: "Netherlands", "Rompslomp Contact ID": "1", "Invoice Email": "nl@example.com", "Active?": true } },
      { id: PL, fields: { "Store Name": "Polish Store", Country: "Poland", "Rompslomp Contact ID": "2", "Invoice Email": "pl@example.com", "Active?": true } }
    ],
    Subscriptions: [], "Subscription Invoices": [], "Payment Batches": []
  };
  let next = 1;
  const airtable = {
    async select(table, { formula = "" } = {}) {
      let rows = tables[table] || [];
      if (table === "Subscription Invoices" && formula) rows = rows.filter((r) => formula.includes(`"${r.fields["Payment Status"]}"`) || formula.includes(`'${r.fields["Payment Status"]}'`));
      return { records: rows.map((r) => ({ id: r.id, fields: { ...r.fields } })), offset: "" };
    },
    async byIds(table, ids) { return new Map((tables[table] || []).filter((r) => ids.includes(r.id)).map((r) => [r.id, { ...r.fields }])); },
    async update(table, id, fields) { Object.assign(tables[table].find((r) => r.id === id).fields, fields); return { id }; },
    async create(table, fields) { const id = `recNEW${String(next++).padStart(11, "0")}`; (tables[table] ||= []).push({ id, fields: { ...fields } }); return { id }; }
  };
  const invoices = [];
  const rompslomp = {
    configured: true,
    async getContact(id) { return { id: Number(id), vat_number: id === "2" ? "PL1" : null }; },
    async searchContacts() { return []; },
    async findInvoice(ref) { return invoices.find((i) => i.api_reference === ref) || null; },
    async getInvoice(id) { const i = invoices.find((x) => String(x.id) === String(id)); if (!i) throw new Error("Rompslomp said no (404)"); return i; },
    async createInvoice({ sales_invoice: s }) {
      const l = s.invoice_lines[0];
      const made = { ...s, id: 100 + invoices.length, status: "concept", invoice_number: null, price_with_vat: Math.round(Number(l.price_per_unit) * (l.vat_type_id === 701184043 ? 1.21 : 1) * 100) / 100 };
      invoices.push(made);
      return made;
    },
    async publishInvoice(id) { const i = invoices.find((x) => x.id === id); i.status = "published"; i.invoice_number ||= `KC-${i.id}`; return i; },
    async pdf() { return Buffer.from("%PDF"); }
  };
  const mails = [];
  const clock = { today, mailFails };
  const store = createSubscriptionsStore({
    airtable, rompslomp, mailFrom: "noreply@example.com", today: () => clock.today,
    sendMail: async (m) => { if (clock.mailFails) throw new Error("SendGrid said no (500)"); mails.push(m); }
  });
  return { tables, airtable, invoices, mails, store, clock, rows: () => tables["Subscription Invoices"].map((r) => r.fields) };
}

const autobid = { store: NL, service: "StockX/GOAT Autobid service", price: "349.95", invoice_day: 31, start: "2026-12-01" };

test("day 31 is the last day of a short month", () => {
  assert.equal(invoiceDateIn("2027-02", 31), "2027-02-28");
  assert.equal(invoiceDateIn("2027-04", 31), "2027-04-30");
  assert.equal(invoiceDateIn("2027-04", 5), "2027-04-05");
});

test("only the last week is caught up on", () => {
  assert.deepEqual(dueMonths({ invoiceDay: 31, from: "2026-01-01", today: "2027-01-03" }), [{ month: "2026-12", date: "2026-12-31" }]);
  assert.deepEqual(dueMonths({ invoiceDay: 1, from: "2026-01-01", today: "2026-12-20" }), []);
  assert.deepEqual(dueMonths({ invoiceDay: 1, from: "2026-12-02", today: "2026-12-03" }), []);
});

test("next invoice date skips months already made", () => {
  const base = { status: "Active", invoiceDay: 31, from: "2026-12-01", today: "2026-12-31" };
  assert.equal(nextInvoiceDate({ ...base, taken: new Set() }), "2026-12-31");
  assert.equal(nextInvoiceDate({ ...base, taken: new Set(["2026-12"]) }), "2027-01-31");
  assert.equal(nextInvoiceDate({ ...base, status: "Paused", taken: new Set() }), "");
});

test("the first month waits for approval, the next one goes by itself, once", async () => {
  const w = world();
  await w.store.add(autobid);
  await w.store.run();
  await w.store.run();
  assert.equal(w.rows().length, 1);
  assert.equal(w.rows()[0]["Payment Status"], "Draft");
  assert.equal(w.rows()[0].Amount, 423.44);
  assert.equal(w.invoices.length, 0);
  assert.equal(w.mails.length, 0);

  const done = await w.store.approve(w.tables["Subscription Invoices"][0].id);
  assert.equal(done.amount, 423.44);
  assert.equal(w.mails.length, 1);
  assert.equal(w.mails[0].to, "nl@example.com");
  assert.equal(w.invoices[0].invoice_lines[0].vat_type_id, 701184043);
  assert.equal(w.tables.Subscriptions[0].fields["Auto Send?"], true);
  await assert.rejects(w.store.approve(w.tables["Subscription Invoices"][0].id), /not a draft/);

  w.clock.today = "2027-01-30";
  await w.store.run();
  assert.equal(w.rows().length, 1);
  w.clock.today = "2027-01-31";
  await Promise.all([w.store.run(), w.store.run()]);
  await w.store.run();
  assert.equal(w.rows().length, 2);
  assert.equal(w.rows()[1]["Payment Status"], "Open");
  assert.equal(w.rows()[1].Period, "January 2027");
  assert.equal(w.invoices.length, 2);
  assert.equal(w.mails.length, 2);
});

test("a run that died after the invoice was made does not make a second", async () => {
  const w = world();
  await w.store.add(autobid);
  await w.store.run();
  const row = w.tables["Subscription Invoices"][0];
  const update = w.airtable.update;
  w.airtable.update = async () => { throw new Error("Airtable down"); };
  await assert.rejects(w.store.approve(row.id), /Airtable down/);
  w.airtable.update = update;
  await w.store.approve(row.id);
  assert.equal(w.invoices.length, 1);
  assert.equal(w.mails.length, 1);
});

test("a failed mail keeps the invoice and is tried again", async () => {
  const w = world({ mailFails: true });
  await w.store.add(autobid);
  await w.store.run();
  const out = await w.store.approve(w.tables["Subscription Invoices"][0].id);
  assert.match(out.mail_error, /SendGrid/);
  assert.equal(w.rows()[0]["Payment Status"], "Open");
  assert.equal(w.rows()[0]["Mail Status"], "Failed");
  w.clock.mailFails = false;
  await w.store.run();
  assert.equal(w.rows()[0]["Mail Status"], "Sent");
  assert.equal(w.invoices.length, 1);
});

test("a store abroad is invoiced without VAT and needs a VAT number", async () => {
  const w = world();
  await w.store.addOneOff({ store: PL, service: "Setup", price: 100, period: "November 2026", date: "2026-11-30" });
  await w.store.approve(w.tables["Subscription Invoices"][0].id);
  assert.equal(w.rows()[0].Amount, 100);
  assert.equal(w.invoices[0].vat_number, "PL1");
  assert.equal(w.invoices[0].date, "2026-11-30");
  assert.equal(w.invoices[0].due_date, "2027-01-07");

  w.tables.Merchants[1].fields["Rompslomp Contact ID"] = "3";
  await w.store.addOneOff({ store: PL, service: "Setup", price: 100, period: "December 2026", date: "2026-12-30" });
  await assert.rejects(w.store.approve(w.tables["Subscription Invoices"][1].id), /no VAT number/);
});

test("paused is not billed, and resuming does not bill what passed", async () => {
  const w = world({ today: "2026-12-10" });
  const { id } = await w.store.add(autobid);
  await w.store.edit(id, { status: "Paused" });
  w.clock.today = "2026-12-31";
  await w.store.run();
  w.clock.today = "2027-01-02";
  await w.store.edit(id, { status: "Active" });
  await w.store.run();
  assert.equal(w.rows().length, 0);
});

test("a skipped month does not come back", async () => {
  const w = world();
  await w.store.add(autobid);
  await w.store.run();
  await w.store.skip(w.tables["Subscription Invoices"][0].id);
  await w.store.run();
  assert.equal(w.rows().length, 1);
  assert.equal(w.rows()[0]["Payment Status"], "Cancelled");
});

test("a concept made earlier in Rompslomp is used, and one published there is not mailed again", async () => {
  const w = world();
  const concept = { api_reference: "x", date: "2026-11-30", due_date: "2027-01-07", id: 900, status: "concept", invoice_number: null, price_with_vat: 2117.2 };
  w.invoices.push(concept);
  await w.airtable.create("Subscription Invoices", { Store: [NL], Service: "A", Period: "May – November", "One-off?": true, "Invoice Date": "2026-11-30", "Amount Excl. VAT": 1749.75, Amount: 2117.2, "Payment Status": "Draft", "Rompslomp Invoice ID": "900" });
  await w.store.run();
  assert.equal(w.rows()[0]["Payment Status"], "Draft");
  concept.status = "published";
  concept.invoice_number = "KC-900";
  await w.store.run();
  assert.equal(w.rows()[0]["Payment Status"], "Open");
  assert.equal(w.rows()[0]["Invoice Number"], "KC-900");
  assert.equal(w.mails.length, 0);
  assert.equal(w.invoices.length, 1);
});

test("the same service twice for one store is refused", async () => {
  const w = world();
  await w.store.add(autobid);
  await assert.rejects(w.store.add(autobid), /already has/);
  await assert.rejects(w.store.add({ ...autobid, service: "B", price: 0 }), /price/);
  await assert.rejects(w.store.add({ ...autobid, service: "B", store: "nope" }), /Pick a store/);
});

test("Open Payments shows and settles it, Earnings counts it without a pair", async () => {
  const w = world();
  await w.store.add(autobid);
  await w.store.run();
  assert.equal((await loadOpenPayments(w.airtable, { kind: "subscriptions" })).count, 0);

  const id = w.tables["Subscription Invoices"][0].id;
  await w.store.approve(id);
  const open = await loadOpenPayments(w.airtable, { kind: "subscriptions" });
  assert.equal(open.total, 423.44);
  assert.equal(open.groups[0].store, "Dutch Store");
  assert.equal(open.groups[0].rows[0].product, "StockX/GOAT Autobid service");

  const paid = await markPaidByBankTransfer({ targets: [{ source: "subscriptions", id }], deps: { airtable: w.airtable } });
  assert.equal(paid.total, 423.44);
  assert.equal(w.rows()[0]["Payment Status"], "Paid");
  assert.deepEqual(w.tables["Payment Batches"][0].fields["Subscription Invoices"], [id]);

  const earned = await createEarningsStore({ airtable: w.airtable }).earnings({ from: "2026-12-01", to: "2026-12-31" });
  assert.equal(earned.rows.length, 1);
  assert.equal(earned.rows[0].where, "Dutch Store");
  assert.equal(earned.totals.all.gross_after_tax, 349.95);
  assert.equal(earned.totals.all.pairs, 0);
  assert.equal(earned.totals.all.fee, 423.44);
});
