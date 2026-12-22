import test from "node:test";
import assert from "node:assert/strict";
import express from "express";

import {
  createNordicPayouts, nordicAmount, nordicFeeExpenseBody, nordicInvoiceBody, nordicKind, NORDIC_CONTACT, parseNordicPayout, planNordicPayout
} from "../admin/nordicPayouts.js";
import { mountMarketplacePayouts } from "../admin/marketplacePayouts.js";
import { indexDocuments, KRUISPOSTEN_PATH, nordicPayoutOfBankLine, planLinks } from "../admin/rompslompLinking.js";

/* ---------------- the pieces of text of a payout, as pdf.js gives them ---------------- */

const ID = "958f091f";
const line = (page, y, ref, date, label, amount) => [
  { page, x: 34, y, text: label[0] },
  ...label.slice(1).map((t, i) => ({ page, x: 34, y: y - 13 * (i + 1), text: t })),
  { page, x: 256, y, text: ref }, { page, x: 256, y: y - 11, text: date },
  { page, x: 380, y, text: amount }, { page, x: 477, y: y + 0.6, text: "—" }, { page, x: 520, y, text: amount }
];
const head = (page, y) => [["I TEM", 34], ["ORDER", 256], ["UNI T P RI C E", 378], ["VAT", 471], ["LI NE TOTAL", 522]].map(([text, x]) => ({ page, x, y, text }));

function runsOf({ sales = [["NS12088", "28/11/2026", "103.00 EUR"], ["BTB1114", "02/12/2026", "1,077.00 EUR"]], deductions = [], total, scheme = "Items are invoiced with VAT0 (intra-EU supply)", subtotal = "VAT (0%)" }) {
  const out = [
    { page: 1, x: 34, y: 800, text: "Self-billing Invoice" }, { page: 1, x: 400, y: 780, text: "Payout ID" }, { page: 1, x: 500, y: 780, text: ID },
    { page: 1, x: 400, y: 766, text: "Issue date" }, { page: 1, x: 500, y: 766, text: "14/12/2026" },
    ...head(1, 553)
  ];
  let y = 525;
  for (const [ref, date, amount] of sales) { out.push(...line(1, y, ref, date, ["UGG Classic Ultra Mini Chestnut", "1137391-CHE · EU 45"], amount)); y -= 44; }
  out.push(...head(2, 802));
  y = 774;
  for (const [label, amount, ref = "Fee"] of deductions) { out.push(...line(2, y, ref, "14/12/2026", ["Fee", label], amount)); y -= 44; }
  out.push({ page: 2, x: 397, y: y - 20, text: "Subtotal" }, { page: 2, x: 523, y: y - 20, text: total });
  out.push({ page: 2, x: 397, y: y - 35, text: subtotal }, { page: 2, x: 523, y: y - 35, text: "0.00 EUR" });
  out.push({ page: 2, x: 397, y: y - 50, text: "Total payable" }, { page: 2, x: 523, y: y - 50, text: total }, { page: 2, x: 34, y: y - 90, text: scheme });
  return out;
}

const sample = () => runsOf({
  deductions: [["Failure to ship order #NS13293 in time", "-13.39 EUR"], ["Fee for cancelling order #NS11680", "-13.39 EUR"]],
  total: "1,153.22 EUR"
});

const order = (id, ref, extra = {}) => ({ id, fields: { "Order ID": `ORD-${id}`, "Shopify Order Number": ref, "Product Name": "UGG", Size: "45", "Linked Inventory Unit": [`u-${id}`], "Fulfillment Status": "Fulfilled", "Bookkeeping Status": "Awaiting self-billing", ...extra } });
const orders = () => new Map([["NS12088", order("a", "NS12088")], ["BTB1114", order("b", "BTB1114")], ["NS13293", order("c", "NS13293")]]);
const units = (vat = "VAT0") => new Map(["a", "b", "c"].map((k) => [`u-${k}`, { "Item ID": k, "VAT Type": vat, "Final Purchase Price": 80, "Final Purchase Price (ex. VAT)": 70 }]));
const bank = { amount: 1153.22, date: "2026-12-15" };
const planOf = (more = {}, runs = sample()) => planNordicPayout({ payout: parseNordicPayout(runs), orders: orders(), units: units(), bank, today: "2026-12-20", ...more });

test("a Nordic payout is read: sales, fees, dates and total over two pages", () => {
  const p = parseNordicPayout(sample());
  assert.equal(p.number, ID);
  assert.equal(p.date, "2026-12-14");
  assert.equal(p.scheme, "vat0");
  assert.equal(p.total, 1153.22);
  assert.deepEqual(p.rows.map((r) => [r.ref, r.date, r.amount]), [["NS12088", "2026-11-28", 103], ["BTB1114", "2026-12-02", 1077], ["Fee", "2026-12-14", -13.39], ["Fee", "2026-12-14", -13.39]]);
  assert.equal(nordicAmount("-13.39 EUR"), -13.39);
  assert.equal(nordicAmount("—"), null);
  assert.throws(() => parseNordicPayout([{ page: 1, x: 0, y: 0, text: "Payout invoice #7333" }]), /not a Nordic/);
});

test("what a deduction is, and the order it is about", () => {
  const kind = (label, ref = "Fee", amount = -13.39) => nordicKind({ ref, label: `Fee ${label}`, amount });
  assert.deepEqual(kind("Failure to ship order #NS10512_4 in time"), { kind: "penalty", ref: "NS10512_4", what: "late shipment" });
  assert.deepEqual(kind("Fee for cancelling order #BTB0397"), { kind: "penalty", ref: "BTB0397", what: "cancellation" });
  assert.deepEqual(kind("NS13627 Defective product"), { kind: "penalty", ref: "NS13627", what: "defective product" });
  assert.deepEqual(kind("NS12087 Not sent, No response"), { kind: "penalty", ref: "NS12087", what: "not sent, no response" });
  assert.deepEqual(kind("Return accepted · #NS11415"), { kind: "correction", ref: "NS11415", what: "return accepted" });
  assert.equal(nordicKind({ ref: "NS1234", label: "UGG", amount: -60 }).kind, "unknown");
  assert.equal(nordicKind({ ref: "Fee", label: "Fee bonus", amount: 5 }).kind, "unknown");
});

test("the plan adds up to the bank line, fees as one expense without VAT", () => {
  const plan = planOf();
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.bookable, true);
  assert.equal(plan.totals.settled, 1153.22);
  const body = nordicFeeExpenseBody({ plan }).expense;
  assert.equal(body.contact_id, NORDIC_CONTACT);
  assert.deepEqual(body.invoice_lines.map((l) => [l.description, l.price_per_unit, l.vat_rate]), [
    [`Nordic payout invoice #${ID} · ORD-c · late shipment`, "13.39", "0"],
    [`Nordic payout invoice #${ID} · NS11680 · cancellation`, "13.39", "0"]
  ]);
  const invoice = nordicInvoiceBody({ row: plan.rows[0], contact: { id: NORDIC_CONTACT, vat_number: "DK44560518" } }).sales_invoice;
  assert.equal(invoice.date, "2026-11-28");
  assert.equal(invoice.vat_number, "DK44560518");
  assert.equal(invoice.api_reference, "a");
  assert.equal(invoice.invoice_lines[0].vat_type_id, 775036437); // reverse charged
  assert.equal(invoice.invoice_lines[0].price_per_unit, "103.00");
});

test("a cent the bank rounded goes on the fees", () => {
  const plan = planOf({ bank: { amount: 1153.23, date: "2026-12-15" } });
  assert.equal(plan.bookable, true);
  assert.equal(plan.totals.settled, 1153.23);
  assert.equal(plan.totals.fees_booked, 26.77);
  assert.equal(nordicFeeExpenseBody({ plan }).expense.invoice_lines.at(-1).price_per_unit, "-0.01");
});

test("no money yet: bookable, without the Kruisposten payments", () => {
  const plan = planOf({ bank: null });
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.awaiting_bank, true);
  assert.deepEqual(plan.settle, []);
  assert.match(plan.warnings.join(), /Not on the bank yet .* stay open/);
  assert.equal(plan.nothing_to_do, false);
});

test("not bookable: another amount, the wrong VAT, an unknown order", () => {
  assert.match(planOf({ bank: { amount: 1100, date: "2026-12-15" } }).problems.join(), /bank line is/);
  assert.match(planOf({ units: units("Margin") }).problems.join(), /Our pair is Margin, Nordic invoiced it as VAT 0%/);
  assert.match(planOf({ orders: new Map() }).problems.join(), /No Nordic Sneakers order in Airtable has number NS12088/);
  const paid = { id: 5, api_reference: "a", invoice_number: "KC202611-1", price_with_vat: "103.0", open_amount: "0.0" };
  assert.match(planOf({ invoices: [paid] }).problems.join(), /paid already/);
});

test("an accepted return credits its invoice, whole sale only", () => {
  const runs = (amount, total) => runsOf({ sales: [["BTB1114", "02/12/2026", "1,077.00 EUR"]], deductions: [["Return accepted · #NS12088", amount]], total });
  const original = { id: 7, api_reference: "a", invoice_number: "KC202611-9", price_with_vat: "103.0", open_amount: "0.0" };
  const plan = planOf({ invoices: [original], bank: { amount: 974, date: "2026-12-15" } }, runs("-103.00 EUR", "974.00 EUR"));
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.rows[1].credit_reference, "credit-7-a");
  assert.equal(plan.totals.settled, 974);
  assert.match(planOf({ invoices: [], bank: { amount: 974, date: "2026-12-15" } }, runs("-103.00 EUR", "974.00 EUR")).problems.join(), /No invoice to credit/);
  assert.match(planOf({ invoices: [original], bank: { amount: 1017, date: "2026-12-15" } }, runs("-60.00 EUR", "1,017.00 EUR")).problems.join(), /not the whole sale/);
});

/* ---------------- booking, against a Rompslomp in memory ---------------- */

const bankLine = { id: 1, amount: "1153.22", paid_at: "2026-12-15", account_path: "activa.liquid_assets.bank_zakelijk_ing_custom", description: `Naam: Hendil ApSOmschrijving: Nordicsneakers payout${ID}IBAN: DK7651480001327610Valutadatum: 15-12-2026` };

function services({ payments = [bankLine] } = {}) {
  const db = { invoices: [], expenses: [], journals: [], payments: [...payments], airtable: [], contacts: [] };
  let n = 100;
  const rompslomp = {
    configured: true, companyId: "1296508534",
    async read() { return { payments: db.payments }; },
    async invoicesOfContact() { return db.invoices; },
    async listExpenses() { return db.expenses; },
    async recentJournals() { return db.journals; },
    async getContact(id) { return { id, vat_number: "DK44560518", is_supplier: false }; },
    async updateContact(id, body) { db.contacts.push([id, body]); },
    async findInvoice(ref) { return db.invoices.find((i) => i.api_reference === ref) || null; },
    async createInvoice({ sales_invoice: s }) { const i = { id: ++n, status: "concept", api_reference: s.api_reference, description: s.description, date: s.date, price_with_vat: s.invoice_lines[0].price_per_unit, open_amount: s.invoice_lines[0].price_per_unit }; db.invoices.push(i); return i; },
    async publishInvoice(id) { const i = db.invoices.find((x) => x.id === id); i.status = "published"; i.invoice_number = `KC202612-${id}`; return i; },
    async createJournal({ journal_entry: j }) { const made = { id: ++n, ...j }; db.journals.push(made); return made; },
    async createExpense({ expense }) { const e = { id: ++n, ...expense, invoice_lines: expense.invoice_lines.map((l) => ({ ...l, price_without_vat: l.price_per_unit })) }; db.expenses.push(e); return e; },
    async createPayment(p) { db.payments.push({ id: ++n, amount: p.amount, description: p.description, paid_at: p.paidAt, account_path: p.accountPath }); }
  };
  const airtable = {
    async select() { return { records: [...orders().values()] }; },
    async byIds() { return units(); },
    async update(table, id, fields) { db.airtable.push([id, fields]); }
  };
  const store = createNordicPayouts({ airtable, rompslomp, readPdf: async () => sample(), now: () => new Date("2026-12-20T12:00:00Z") });
  return { db, store };
}

const PDF = Buffer.from("%PDF-1.7 x");

test("booking makes every document once, also when it is done again", async () => {
  const { db, store } = services();
  for (let i = 0; i < 2; i++) {
    const job = store.book(PDF);
    await job.promise;
    assert.equal(job.state, "done", job.error);
  }
  assert.equal(db.invoices.length, 2);
  assert.equal(db.journals.length, 2);
  assert.equal(db.expenses.length, 1);
  const made = db.payments.filter((p) => p.description.startsWith(`Nordic payout #${ID}:`));
  assert.equal(made.length, 3);
  assert.equal(Math.round(made.reduce((s, p) => s + Number(p.amount), 0) * 100), 115322);
  assert.deepEqual(db.contacts, [[NORDIC_CONTACT, { contact: { is_supplier: true } }]]);
  assert.ok(db.airtable.some(([id, f]) => id === "a" && f["Bookkeeping Status"] === "Invoiced"));

  // The linking script links what was booked: both invoices, the fees, the bank line.
  const payments = db.payments;
  const docs = indexDocuments({ invoices: db.invoices, expenses: db.expenses, unpaidExpenseIds: new Set(db.expenses.map((e) => e.id)) });
  const plan = planLinks({ payments, allPayments: payments, docs });
  assert.deepEqual(plan.link.map((r) => r.rule).sort(), ["nordic_bank", "nordic_document", "nordic_document", "nordic_fees"]);
  assert.deepEqual(plan.review, []);

  const [row] = (await store.overview({ fresh: true })).payouts;
  assert.equal(row.status, "bank_line"); // the bank line itself is still unbooked
});

test("a payout not on the bank: invoices and fees now and open, the payments once the money is in", async () => {
  const { db, store } = services({ payments: [] });
  const job = store.book(PDF);
  await job.promise;
  assert.equal(job.state, "done", job.error);
  assert.equal(db.invoices.length, 2);
  assert.equal(db.expenses.length, 1);
  assert.ok(db.invoices.every((i) => i.description.endsWith(`, payout #${ID})`)));
  assert.equal(db.payments.length, 0);
  assert.match(job.log.at(-1), /no Kruisposten payments/);

  // The list shows it booked and not paid, its invoices open.
  const [row] = (await store.overview({ fresh: true })).payouts;
  assert.match(row.status, /^booked_(unpaid|late)$/);
  assert.equal(row.invoices, 2);
  assert.equal(row.open_invoices, 2);

  // The money comes: booking again only makes the payments.
  db.payments.push(bankLine);
  const again = store.book(PDF);
  await again.promise;
  assert.equal(again.state, "done", again.error);
  assert.equal(db.invoices.length, 2);
  assert.equal(db.expenses.length, 1);
  const made = db.payments.filter((p) => p.description.startsWith(`Nordic payout #${ID}:`));
  assert.equal(made.length, 3);
  assert.equal(Math.round(made.reduce((s, p) => s + Number(p.amount), 0) * 100), 115322);
  const [paid] = (await store.overview({ fresh: true })).payouts;
  assert.equal(paid.status, "bank_line");
});

test("the bank line names its payout, and waits until it is booked", () => {
  assert.equal(nordicPayoutOfBankLine(bankLine.description), ID);
  assert.equal(nordicPayoutOfBankLine("Naam: WOOVIN B.V.Omschrijving: Payout 7459IBAN: NL44"), "");
  const docs = indexDocuments({});
  const plan = planLinks({ payments: [bankLine], allPayments: [bankLine], docs });
  assert.equal(plan.link.length, 0);
  assert.match(plan.review[0].reason, /not booked yet .*Marketplace Payouts/);
  const short = { id: 2, amount: 1, paid_at: "2026-12-15", account_path: KRUISPOSTEN_PATH, description: `Nordic payout #${ID}: KC202612-1 (ORD-1)` };
  assert.match(planLinks({ payments: [bankLine], allPayments: [bankLine, short], docs }).review[0].reason, /add up to € 1.00/);
});

test("one set of routes for every platform, the old page leads to the new one", async (t) => {
  const seen = [];
  const store = {
    preview: async (pdf) => { seen.push(pdf.toString()); return { number: "1" }; },
    fetchPdf: async (n) => Buffer.from(`fetched ${n}`),
    overview: async () => { throw new Error("boom"); }
  };
  const app = express();
  mountMarketplacePayouts(app, { platforms: { nordic: { label: "Nordic Sneakers", store }, woovin: { label: "Woovin", store: { preview: store.preview } } }, pageFile: "" });
  const server = app.listen(0);
  t.after(() => server.close());
  const at = `http://127.0.0.1:${server.address().port}`;
  const post = (path, options = {}) => fetch(`${at}/api/admin/marketplace-payouts/${path}`, { method: "POST", ...options });

  assert.equal((await post("nordic/preview?n=958f091f")).status, 200);
  assert.equal((await post("woovin/preview", { headers: { "Content-Type": "application/pdf" }, body: "%PDF" })).status, 200);
  assert.deepEqual(seen, ["fetched 958f091f", "%PDF"]);
  assert.equal((await post("woovin/preview")).status, 400);
  assert.equal((await post("constructor/preview")).status, 404);
  assert.equal((await fetch(`${at}/api/admin/marketplace-payouts/nordic/overview`)).status, 500);
  const old = await fetch(`${at}/admin/woovin-payouts`, { redirect: "manual" });
  assert.equal(old.headers.get("location"), "/admin/marketplace-payouts?platform=woovin");
});
