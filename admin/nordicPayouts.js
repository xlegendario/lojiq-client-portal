// admin/nordicPayouts.js
//
// Booking a Nordic Sneakers payout (Finance › Marketplace Payouts › Nordic).
//
// Nordic (Hendil ApS, Denmark) pays every Monday for what reached them, one
// transfer per payout, and writes the invoice itself: a "Self-billing
// Invoice" PDF per payout, margin pairs and VAT 0% pairs apart. Their Seller
// API gives the payouts and the PDFs, so nothing has to be uploaded while
// NORDIC_API_KEY is set; without it the PDF can be dropped on the page.
//
//   paid order           a sales invoice at the price, dated on the sale,
//                        with its Voorraadcorrectie, and the Airtable fields
//   "Return accepted"    a credit invoice (the Returns flow's, if it made one)
//   any other deduction  (late shipment, cancelling, a defect) a line on one
//                        expense from Hendil on Transacties, without VAT, as
//                        Nordic charges none
//   settlement           a Kruisposten payment per document, adding up to the
//                        bank line to the cent
//
// Unlike Woovin a payout is only booked once its money is on the bank:
// Nordic makes the invoice before it pays, and the transfer can stay away
// (8a288a9a of 14-12-2026 was not there on the 20th). Booking it earlier
// would put "Paid" on orders nobody has paid.
//
// The linking script (admin/rompslompLinking.js) links the payments
// "Nordic payout #<id>: …" and the bank line; Open Payments follows the
// invoices to Paid from there.

import crypto from "crypto";

import { creditInvoiceBody } from "./externalSalesInvoicing.js";
import { invoicePlan } from "./adminCollectiveInvoices.js";
import { expenseTotal, nordicPayoutOfBankLine } from "./rompslompLinking.js";
import { BOOKS_CLOSED_UNTIL, COMPANY_ID, FEE_ACCOUNT, KRUISPOSTEN, todayIn, WoovinPayoutError as PayoutError } from "./woovinPayouts.js";

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const first = (value) => (Array.isArray(value) ? value[0] : value);
const round2 = (value) => Math.round(Number(value || 0) * 100) / 100;
const cents = (value) => Math.round(Number(value || 0) * 100);
const euro = (value) => `€ ${Number(value || 0).toFixed(2).replace(".", ",")}`;

const ORDERS = "Unfulfilled Orders Log";
const UNITS = "Inventory Units";
const MARKETPLACE = "Nordic Sneakers";

export const NORDIC_CONTACT = 1129280102; // Hendil APS BU-00052
const VAT_NONE = 688369464; // vrijgesteld
const STOCK = { id: 1981496874, path: "activa.current_assets.voorraad_scout_custom" };
const REVENUE = { id: 589136361, path: "profit.revenue.sneakers_custom" };
export const NORDIC_OVERVIEW_FROM = "2026-11-20"; // the first payout was 23-11-2026
// The bank line can be a cent off the invoice (486,71 came in as 486,72).
const ROUNDING_MAX = 0.05;
const INVOICE_PAGES = 60;

const ORDER_FIELDS = [
  "Order ID", "Shopify Order Number", "Marketplace", "Fulfillment Status", "Bookkeeping Status",
  "Rompslomp Invoice ID", "Rompslomp Invoice Number", "Rompslomp Credit Invoice Number", "Rompslomp Journal Entry ID",
  "Order Date", "Linked Inventory Unit", "Product Name", "Size", "SKU", "VAT Type"
];
const UNIT_FIELDS = ["Item ID", "VAT Type", "Final Purchase Price", "Final Purchase Price (ex. VAT)"];

const amsterdamDay = (value) => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(d);
};

function plusDays(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/* ---------------- reading the PDF ---------------- */

// "-13.39 EUR", "1,234.50 EUR" → number; null when it is not an amount.
export function nordicAmount(value) {
  const m = text(value).replace(/\s/g, "").match(/^([-−]?)([\d,]+\.\d{2})EUR$/);
  if (!m) return null;
  const n = Number(m[2].replace(/,/g, ""));
  return m[1] ? -n : n;
}

// "28/11/2026" → "2026-11-28"
const isoDay = (value) => {
  const m = text(value).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : "";
};

export const payoutId = (value) => text(value).toLowerCase().match(/^#?([0-9a-f]{8})$/)?.[1] || "";

/*
 * Every piece of text of the PDF with its place. Their PDF names its
 * characters by glyph, which the small reader for Woovin's does not do, so
 * this one is read with pdf.js - loaded when it is needed, not at start-up.
 */
export async function nordicPdfRuns(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.subarray(0, 5).toString("latin1") !== "%PDF-") throw new PayoutError("That is not a PDF.", 400);
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, isEvalSupported: false, verbosity: 0 });
  try {
    const doc = await task.promise;
    const runs = [];
    for (let page = 1; page <= doc.numPages; page++) {
      const { items } = await (await doc.getPage(page)).getTextContent();
      for (const item of items) if (text(item.str)) runs.push({ page, x: item.transform[4], y: item.transform[5], text: text(item.str) });
    }
    return runs;
  } finally {
    await task.destroy();
  }
}

// Headings are set with wide letter spacing and come out as "I TEM",
// "UNI T P RI C E": compared without spaces.
const bare = (value) => text(value).replace(/\s/g, "").toUpperCase();

/*
 * The payout from those pieces:
 *   { number, date, scheme: "margin" | "vat0", rows: [{ ref, date, label,
 *     amount }], total }
 * A row starts where the ORDER column has an order number or "Fee"; what it
 * is stands on the same height and below it, down to the next row.
 */
export function parseNordicPayout(runs) {
  const all = runs.map((r) => r.text).join(" ");
  const packed = bare(all);
  const number = payoutId(packed.match(/PAYOUTID:?#?([0-9A-F]{8})/)?.[1]);
  if (!number || !/SELF-?BILLING/.test(packed)) throw new PayoutError("This is not a Nordic Sneakers payout: no self-billing invoice with a Payout ID on it.", 400);

  const dateHit = packed.match(/ISSUEDATE:?(\d{2}\/\d{2}\/\d{4})/)?.[1];
  const date = isoDay(dateHit);
  const scheme = /MARGINSCHEME/.test(packed) ? "margin" : /VAT\(?0%?\)?/.test(packed) ? "vat0" : "";
  if (!scheme) throw new PayoutError(`Payout #${number}: it does not say whether it is margin scheme or VAT 0%.`, 422);

  const rows = [];
  let total = null;

  for (const page of [...new Set(runs.map((r) => r.page))]) {
    const here = runs.filter((r) => r.page === page);
    const totalLabel = here.find((r) => bare(r.text) === "TOTALPAYABLE");
    if (totalLabel) {
      const value = here.filter((r) => Math.abs(r.y - totalLabel.y) < 3 && r.x > totalLabel.x).map((r) => nordicAmount(r.text)).find((n) => n !== null);
      if (value !== undefined) total = value;
    }

    const head = here.find((r) => bare(r.text) === "ORDER" && here.some((o) => bare(o.text) === "LINETOTAL" && Math.abs(o.y - r.y) < 3));
    if (!head) continue;
    const subtotal = here.filter((r) => /^SUBTOTAL/.test(bare(r.text))).map((r) => r.y);
    const end = subtotal.length ? Math.max(...subtotal) : -Infinity;
    const table = here.filter((r) => r.y < head.y - 3 && r.y > end + 3);
    const inOrder = (r) => Math.abs(r.x - head.x) < 15;
    const starts = table.filter((r) => inOrder(r) && !isoDay(r.text)).sort((a, b) => b.y - a.y);

    starts.forEach((start, i) => {
      const below = starts[i + 1] ? starts[i + 1].y + 3 : -Infinity;
      const block = table.filter((r) => r.y <= start.y + 3 && r.y > below);
      // The line total is the last amount on the row's own height.
      const value = block.filter((r) => Math.abs(r.y - start.y) < 3 && r.x > head.x + 50)
        .sort((a, b) => a.x - b.x).map((r) => nordicAmount(r.text)).filter((n) => n !== null).at(-1);
      if (value === undefined) throw new PayoutError(`Payout #${number}: the row "${start.text}" has no amount.`, 422);
      const label = block.filter((r) => r.x < head.x - 15).sort((a, b) => b.y - a.y || a.x - b.x).map((r) => r.text).join(" ");
      rows.push({ ref: start.text, date: isoDay(block.find((r) => inOrder(r) && isoDay(r.text))?.text), label, amount: value });
    });
  }

  if (!rows.length) throw new PayoutError(`Payout #${number} has no rows.`, 422);
  if (total === null) throw new PayoutError(`Payout #${number}: "Total payable" could not be read.`, 422);
  return { number, date, scheme, rows, total };
}

/*
 * What a row is. A deduction names the order it is about ("Failure to ship
 * order #NS13293 in time"); an accepted return takes a sale back, anything
 * else that is taken off is a cost.
 */
const ORDER_NUMBER = /\b([A-Z]{2,4}\d{3,}(?:_\d+)?)\b/;

export function nordicKind(row) {
  const isFee = /^Fee$/i.test(row.ref);
  if (!isFee && row.amount > 0) return { kind: "sale", ref: row.ref, what: "" };
  // The order after a "#", or else any order number in the words.
  const about = row.label.match(/#([A-Z]{2,4}\d{3,}(?:_\d+)?)/)?.[1] || (isFee ? row.label.match(ORDER_NUMBER)?.[1] || "" : row.ref);
  if (!(row.amount < 0)) return { kind: "unknown", ref: about, what: row.label };
  if (/return accepted/i.test(row.label)) return { kind: "correction", ref: about, what: "return accepted" };
  const what = /failure to ship/i.test(row.label) ? "late shipment"
    : /cancel/i.test(row.label) ? "cancellation"
      : /defect/i.test(row.label) ? "defective product"
        : isFee ? text(row.label.replace(/^Fee\s+/i, "").replace(/#?\b[A-Z]{2,4}\d{3,}(_\d+)?\b/g, "")).toLowerCase() || "fee" : "";
  // A minus on an order itself without a reason we know: not guessed.
  if (!what) return { kind: "unknown", ref: about, what: row.label };
  return { kind: "penalty", ref: about, what };
}

/* ---------------- the plan ---------------- */

const isCredit = (invoice) => Number(invoice?.price_with_vat) < 0;
const SCHEME_VAT = { margin: ["Margin"], vat0: ["VAT0", "VAT21"] };

const planFor = (vatType) => invoicePlan({ vatType, storeCountry: "Denmark", clientCountry: "Denmark" });

/*
 * The plan for one payout, pure. bank is the bank line { amount, date } or
 * null; the rest as planPayout in woovinPayouts.js. The result has the same
 * shape, so the page shows both alike.
 */
export function planNordicPayout({ payout, orders = new Map(), units = new Map(), invoices = [], bank = null, expense = null, payments = [], closedUntil = BOOKS_CLOSED_UNTIL, today = todayIn() }) {
  const problems = [];
  const warnings = [];
  const tag = `Nordic payout #${payout.number}`;
  const paymentsDone = new Map(payments.map((p) => [text(p.description), p]));

  const invoiceOf = (record) => {
    if (!record) return null;
    const id = text(record.fields?.["Rompslomp Invoice ID"]);
    return invoices.find((i) => !isCredit(i) && id && String(i.id) === id) ||
      invoices.find((i) => !isCredit(i) && i.api_reference === record.id) || null;
  };

  const seen = new Set();
  const rows = payout.rows.map((row) => {
    const { kind, ref, what } = nordicKind(row);
    const record = orders.get(ref) || null;
    const f = record?.fields || {};
    const unitId = first(f["Linked Inventory Unit"]);
    const unit = unitId ? units.get(unitId) || null : null;
    const penalty = kind === "penalty";
    const out = {
      ref, section: kind === "correction" ? "correction" : "order", kind, what,
      price: penalty ? 0 : Math.abs(row.amount), processing: 0, fee: 0, compensation: penalty ? -row.amount : 0, vat: 0, total: row.amount,
      record_id: record?.id || "", order_id: text(f["Order ID"]), product: text(f["Product Name"]), size: text(f.Size), sku: text(first(f.SKU)),
      fulfillment: text(f["Fulfillment Status"]), bookkeeping: text(f["Bookkeeping Status"]),
      api_status: "", notes: [], problems: [], action: "", invoice: null, kruispost: 0, airtable: null, sale_date: ""
    };

    if (kind === "sale" || kind === "correction") {
      const key = `${kind}:${ref}`;
      if (seen.has(key)) out.problems.push("This order is on the payout twice.");
      seen.add(key);
      if (!record) out.problems.push(`No ${MARKETPLACE} order in Airtable has number ${ref}.`);
    }

    if (kind === "sale") {
      const existing = invoiceOf(record);
      const saleDay = row.date || amsterdamDay(f["Order Date"]);
      out.sale_date = saleDay;
      out.kruispost = row.amount;

      if (existing) {
        out.invoice = { id: existing.id, number: existing.invoice_number, open: Number(existing.open_amount), amount: Number(existing.price_with_vat), date: existing.date };
        out.action = `Invoiced already: ${existing.invoice_number}`;
        if (cents(existing.price_with_vat) !== cents(row.amount)) out.problems.push(`${existing.invoice_number} is ${euro(existing.price_with_vat)}, Nordic paid ${euro(row.amount)}.`);
        if (!paymentsDone.has(`${tag}: ${existing.invoice_number} (${out.order_id || `Nordic ${ref}`})`) && cents(existing.open_amount) < cents(row.amount)) {
          out.problems.push(`${existing.invoice_number} has only ${euro(existing.open_amount)} open: it is paid already, so this payout cannot pay it.`);
        }
        if (text(f["Bookkeeping Status"]) !== "Invoiced") {
          out.airtable = { "Rompslomp Invoice ID": String(existing.id), "Rompslomp Invoice Number": text(existing.invoice_number), "Bookkeeping Status": "Invoiced" };
        }
      } else if (record) {
        const vatType = text(first(unit?.["VAT Type"]) || first(f["VAT Type"]));
        const route = planFor(vatType);
        if (!route) out.problems.push(`The pair has no VAT type${unit ? ` (${text(unit["Item ID"])})` : ""}, so the invoice route is unknown.`);
        // Their invoice is the document: ours has to carry the same VAT treatment.
        else if (!SCHEME_VAT[payout.scheme].includes(vatType)) {
          out.problems.push(`Our pair is ${vatType}, Nordic invoiced it as ${payout.scheme === "margin" ? "margin scheme" : "VAT 0%"}.`);
        }
        if (["Invoiced", "Invoiced by Make"].includes(text(f["Bookkeeping Status"])) || text(f["Rompslomp Invoice ID"])) {
          out.problems.push(`Airtable says it is invoiced (${text(f["Rompslomp Invoice Number"]) || text(f["Bookkeeping Status"])}), but that invoice was not found in Rompslomp.`);
        }
        if (!saleDay) out.problems.push("No sale date.");
        const cost = route && unit ? round2(first(unit[route.costAmountField])) : 0;
        if (route && !(cost > 0)) out.notes.push("No purchase price on the unit: the Voorraadcorrectie is left to do by hand.");
        const date = saleDay && saleDay > closedUntil ? saleDay : today;
        if (saleDay && saleDay <= closedUntil) out.notes.push(`Sold ${saleDay}, in a VAT period that is filed: dated today.`);
        out.new_invoice = { date, route: route?.label || "", vat_type: vatType, cost, unit_id: unitId || "", item_id: text(unit?.["Item ID"]) };
        out.action = `New invoice, ${route?.label || "?"}, dated ${date}`;
        if (["Cancelled", "Returned"].includes(out.fulfillment)) out.notes.push(`The order is ${out.fulfillment} here, but Nordic paid it.`);
      }
    } else if (kind === "correction") {
      const original = invoiceOf(record);
      if (record && !original) out.problems.push("No invoice to credit was found: book the payout it was paid on first.");
      // Part of a price back is not the sale undone, and the credit would be.
      else if (original && cents(original.price_with_vat) !== -cents(row.amount)) out.problems.push(`${original.invoice_number} is ${euro(original.price_with_vat)}, Nordic takes back ${euro(-row.amount)}: not the whole sale.`);
      const reference = original && record ? `credit-${original.id}-${record.id}` : "";
      const creditNumber = text(f["Rompslomp Credit Invoice Number"]);
      const credit = invoices.find((i) => isCredit(i) && ((reference && i.api_reference === reference) || (creditNumber && i.invoice_number === creditNumber))) || null;
      out.original = original ? { id: original.id, number: original.invoice_number } : null;
      out.credit = credit ? { id: credit.id, number: credit.invoice_number, amount: Number(credit.price_with_vat) } : null;
      out.credit_reference = reference;
      if (credit && cents(credit.price_with_vat) !== cents(row.amount)) out.problems.push(`Credit ${credit.invoice_number} is ${euro(credit.price_with_vat)}, Nordic takes back ${euro(-row.amount)}.`);
      out.action = credit ? `Credited already: ${credit.invoice_number}` : original ? `Credit invoice for ${original.invoice_number}` : "Credit invoice";
      out.kruispost = row.amount;
    } else if (kind === "penalty") {
      out.action = `Cost: ${what}`;
      if (!["late shipment", "cancellation"].includes(what)) out.notes.push(`Nordic says: ${row.label.replace(/^Fee\s+/i, "")}`);
    } else {
      out.problems.push(`Not recognised: "${row.ref} ${row.label}" ${euro(row.amount)}.`);
    }

    return out;
  });

  const sumOf = (kind, field) => round2(rows.filter((r) => r.kind === kind).reduce((s, r) => s + r[field], 0));
  const sales = sumOf("sale", "price");
  const credits = sumOf("correction", "price");
  const fees = sumOf("penalty", "compensation");
  const onPaper = round2(payout.rows.reduce((s, r) => s + r.amount, 0));

  if (cents(Math.abs(onPaper - payout.total)) > cents(ROUNDING_MAX)) problems.push(`The rows add up to ${euro(onPaper)}, the invoice says ${euro(payout.total)}.`);
  if (!payout.date) problems.push("The issue date could not be read.");

  // Not on the bank yet: the invoices and the fees are booked now and stay
  // open, so Open Payments keeps them as not paid. Booking it again once the
  // money is in makes the Kruisposten payments (Dario, 22-12-2026).
  if (!bank) warnings.push(`Not on the bank yet (${euro(payout.total)}, "Nordicsneakers payout ${payout.number}"): the invoices and the fee expense are booked now and stay open. Book it again once the money is in; that makes the Kruisposten payments.`);
  else if (cents(Math.abs(bank.amount - payout.total)) > cents(ROUNDING_MAX)) problems.push(`The bank line is ${euro(bank.amount)}, the invoice says ${euro(payout.total)}.`);

  // What the bank rounded goes on the fee expense, so Kruisposten ends on zero.
  const received = bank ? round2(bank.amount) : payout.total;
  const rounding = round2(sales - credits - fees - received);
  const feesBooked = expense ? round2(expense.total) : fees ? round2(fees + rounding) : 0;
  const difference = round2(sales - credits - feesBooked - received);
  // An expense booked before the money came has no bank rounding on it.
  if (expense && cents(difference) && bank && cents(Math.abs(difference)) <= cents(ROUNDING_MAX)) warnings.push(`The bank rounded ${euro(Math.abs(difference))} that is not on the fee expense: book it on Kruisposten by hand, the linking script leaves this bank line.`);
  else if (expense && cents(difference)) problems.push(`The fee expense for #${payout.number} is in Rompslomp at ${euro(expense.total)}, it should be ${euro(fees + rounding)}.`);
  else if (cents(difference) && bank) warnings.push(`The bank line is ${euro(Math.abs(difference))} off and there are no fees to put that on: book the difference on Kruisposten by hand, the linking script leaves this bank line.`);

  const expenseDate = payout.date && payout.date > closedUntil ? payout.date : today;
  for (const r of rows) for (const p of r.problems) problems.push(`${r.order_id || r.ref || "?"}: ${p}`);

  const settle = !bank ? [] : [
    ...rows.filter((r) => r.kind === "sale" || r.kind === "correction").map((r) => ({ ref: r.ref, kind: r.kind, amount: round2(r.kruispost), order_id: r.order_id })),
    ...(feesBooked ? [{ ref: "", kind: "fees", amount: -feesBooked, order_id: "" }] : [])
  ];

  return {
    number: payout.number,
    date: payout.date,
    date_text: payout.date.split("-").reverse().join("-"),
    tag,
    scheme: payout.scheme,
    received: bank ? bank.date : "",
    rows,
    counts: {
      sales: rows.filter((r) => r.kind === "sale").length,
      new_invoices: rows.filter((r) => r.kind === "sale" && !r.invoice).length,
      invoiced: rows.filter((r) => r.kind === "sale" && r.invoice).length,
      refunded: 0,
      penalties: rows.filter((r) => r.kind === "penalty").length,
      corrections: rows.filter((r) => r.kind === "correction").length,
      airtable: rows.filter((r) => r.airtable).length
    },
    totals: { sales, credits, fees, fees_booked: feesBooked, bank: received, difference, settled: round2(settle.reduce((s, p) => s + p.amount, 0)) },
    fee_lines: rows.filter((r) => r.kind === "penalty").map((r) => ({ ref: r.ref, order_id: r.order_id, what: r.what, amount: round2(r.compensation) })),
    rounding: fees && !expense ? rounding : 0,
    expense: expense ? { id: expense.id, number: expense.invoice_number, total: Number(expense.total), date: expense.date } : null,
    expense_date: expenseDate,
    settle,
    awaiting_bank: !bank,
    payments_done: [...paymentsDone.keys()],
    nothing_to_do: rows.every((r) => (r.kind !== "sale" || r.invoice) && (r.kind !== "correction" || r.credit)) &&
      (Boolean(expense) || !cents(feesBooked)) && settle.every((s) => paymentsDone.has(paymentText({ tag }, s, s.kind === "sale" ? rows.find((r) => r.kind === "sale" && r.ref === s.ref)?.invoice?.number : rows.find((r) => r.kind === "correction" && r.ref === s.ref)?.credit?.number))),
    problems,
    warnings,
    bookable: problems.length === 0
  };
}

/* ---------------- Rompslomp bodies ---------------- */

export function nordicInvoiceBody({ row, contact, payoutNumber = "" }) {
  const route = planFor(row.new_invoice.vat_type);
  return {
    sales_invoice: {
      date: row.new_invoice.date,
      due_date: plusDays(row.new_invoice.date, 7),
      payment_method: "pay_transfer",
      description: `${row.order_id} (Nordic ${row.ref}${payoutNumber ? `, payout #${payoutNumber}` : ""})`,
      contact_id: contact.id,
      currency: "eur",
      currency_exchange_rate: "1.0",
      template_id: route.templateId,
      vat_number: route.withVatNumber ? text(contact.vat_number) || null : null,
      api_reference: row.record_id,
      sale_type: "supply",
      distance_sale: false,
      invoice_lines: [{
        description: row.product || `Nordic ${row.ref}`,
        extended_description: row.size || "",
        price_per_unit: row.price.toFixed(2),
        quantity: "1.0",
        vat_rate: "",
        vat_type_id: route.vatTypeId,
        ...(route.lineAccount ? { account_id: REVENUE.id, account_path: REVENUE.path } : {})
      }]
    }
  };
}

export function nordicJournalBody({ row, invoiceNumber }) {
  const route = planFor(row.new_invoice.vat_type);
  const value = Number(row.new_invoice.cost).toFixed(2);
  return {
    journal_entry: {
      description: `Voorraadcorrectie ${invoiceNumber}`,
      date: row.new_invoice.date,
      lines: [
        { account_id: route.costAccountId, account_path: route.costAccountPath || "profit.costs.sneakers_custom", debit_amount: value, credit_amount: null },
        { account_id: STOCK.id, account_path: STOCK.path, debit_amount: null, credit_amount: value }
      ]
    }
  };
}

const feeTag = (number) => `Nordic payout invoice #${number}`;

export function nordicFeeExpenseBody({ plan }) {
  const line = (description, extra, value) => ({
    description, extended_description: extra, price_per_unit: value.toFixed(2), quantity: "1.0", vat_rate: "0", vat_type_id: VAT_NONE
  });
  return {
    expense: {
      date: plan.expense_date,
      state: "published",
      currency: "eur",
      contact_id: NORDIC_CONTACT,
      type_account_id: FEE_ACCOUNT.id,
      invoice_lines: [
        ...plan.fee_lines.map((l) => line([feeTag(plan.number), l.order_id || l.ref, l.what].filter(Boolean).join(" · "), l.ref ? `Nordic ${l.ref}` : "", l.amount)),
        ...(cents(plan.rounding) ? [line(`${feeTag(plan.number)} · afronding`, "", plan.rounding)] : [])
      ]
    }
  };
}

const paymentText = (plan, s, document) =>
  s.kind === "fees" ? `${plan.tag}: kosten payout invoice #${plan.number}` : `${plan.tag}: ${document} (${s.order_id || `Nordic ${s.ref}`})`;

/* ---------------- the work ---------------- */

/*
 * deps as createWoovinPayouts, with nordicKey (NORDIC_API_KEY, used for
 * reading /payouts and their invoices only).
 */
export function createNordicPayouts({ airtable, rompslomp, fetchImpl = fetch, nordicKey = "", nordicBase = "https://cdn.nordicsneakers.dk/seller/api", returnsFlow = () => null, closedUntil = BOOKS_CLOSED_UNTIL, now = () => new Date(), files = null, readPdf = nordicPdfRuns }) {
  const jobs = new Map();
  const pdfsHere = new Set();
  const hasApi = Boolean(text(nordicKey));

  function ready() {
    if (!rompslomp?.configured) throw new PayoutError("Booking needs ROMPSLOMP_API_TOKEN on this service.", 503);
    if (String(rompslomp.companyId) !== COMPANY_ID) throw new PayoutError(`Nordic payouts are booked in company ${COMPANY_ID} only; this service points at ${rompslomp.companyId}.`, 503);
  }

  async function nordic(path) {
    const response = await fetchImpl(`${nordicBase}${path}`, {
      headers: { Authorization: `Bearer ${nordicKey}`, "User-Agent": "Mozilla/5.0 (lojiq-admin)" },
      signal: AbortSignal.timeout(30_000)
    });
    if (!response.ok) throw new PayoutError(`Nordic's API answered ${response.status}.`, 502);
    return response;
  }

  async function keep(number, buffer) {
    if (!files?.configured || pdfsHere.has(number)) return "";
    try {
      await files.save(number, buffer);
      pdfsHere.add(number);
      return "";
    } catch (err) {
      return `The PDF could not be kept here (${err.message}); it can be booked all the same.`;
    }
  }

  // A payout's PDF by its id: the one kept here, else from Nordic.
  async function fetchPdf(value) {
    const number = payoutId(value);
    if (!number) throw new PayoutError("Which payout?", 400);
    if (files?.configured) {
      const kept = await files.download(number).catch(() => null);
      if (kept) { pdfsHere.add(number); return kept; }
    }
    if (!hasApi) throw new PayoutError(`The PDF of payout #${number} is not here: drop it on this page, or set NORDIC_API_KEY on this service.`, 404);
    const buffer = Buffer.from(await (await nordic(`/payouts/${number}/invoice`)).arrayBuffer());
    await keep(number, buffer);
    return buffer;
  }

  async function ordersByRef(refs) {
    const out = new Map();
    for (let i = 0; i < refs.length; i += 30) {
      const chunk = refs.slice(i, i + 30);
      const { records } = await airtable.select(ORDERS, {
        formula: `AND({Marketplace} = '${MARKETPLACE}', OR(${chunk.map((r) => `{Shopify Order Number} = '${r}'`).join(",")}))`,
        fields: ORDER_FIELDS,
        pageSize: 100
      });
      for (const record of records) {
        const ref = text(record.fields?.["Shopify Order Number"]);
        // Two records for one number: the one that was not cancelled.
        if (!out.has(ref) || text(out.get(ref).fields?.["Fulfillment Status"]) === "Cancelled") out.set(ref, record);
      }
    }
    return out;
  }

  /*
   * Rompslomp's pages, kept two minutes: checking several payouts after each
   * other reads the same ones. Booking starts by forgetting them, and looks
   * again for the fee expense and the payments before it makes any.
   */
  const pages = new Map();

  function once(key, read) {
    const hit = pages.get(key);
    if (hit && Date.now() - hit.at < 2 * 60_000) return hit.rows;
    const rows = read();
    pages.set(key, { at: Date.now(), rows });
    rows.catch(() => pages.delete(key));
    return rows;
  }

  async function feeExpenseOf(payout) {
    const until = plusDays(payout.date || todayIn(now()), -7);
    for (let page = 1; page <= 80; page++) {
      const rows = await once(`expenses ${page}`, () => rompslomp.listExpenses({ page }));
      const hit = rows.find((e) => (e.invoice_lines || []).some((l) => text(l.description).startsWith(feeTag(payout.number))));
      if (hit) return { ...hit, total: expenseTotal(hit) };
      if (rows.length < 100 || text(rows.at(-1)?.date) < until) break;
    }
    return null;
  }

  // Rompslomp's payments from a day on, newest first.
  async function paymentsSince(day, selection = "all") {
    const out = [];
    for (let page = 1; page <= 200; page++) {
      const path = `/payments?selection=${selection}&page=${page}&per_page=100`;
      const rows = (await once(path, () => rompslomp.read(path)))?.payments || [];
      out.push(...rows);
      if (rows.length < 100 || text(rows.at(-1)?.paid_at).slice(0, 10) < day) break;
    }
    return out;
  }

  const isBank = (p) => /bank_zakelijk/.test(text(p.account_path));

  async function gather(buffer) {
    ready();
    const payout = parseNordicPayout(await readPdf(buffer));
    const refs = [...new Set(payout.rows.map((r) => nordicKind(r).ref).filter((r) => /^[A-Z0-9_]+$/i.test(r)))];
    const orders = await ordersByRef(refs);
    const unitIds = [...orders.values()].map((o) => first(o.fields?.["Linked Inventory Unit"])).filter(Boolean);
    const units = unitIds.length ? await airtable.byIds(UNITS, unitIds, UNIT_FIELDS) : new Map();

    // One after the other: Rompslomp answers 429 to a burst.
    const invoices = await rompslomp.invoicesOfContact(NORDIC_CONTACT, INVOICE_PAGES);
    const expense = await feeExpenseOf(payout);
    const payments = await paymentsSince(plusDays(payout.date || todayIn(now()), -3));
    const line = payments.find((p) => isBank(p) && nordicPayoutOfBankLine(p.description) === payout.number);
    const plan = planNordicPayout({
      payout, orders, units, invoices, expense, closedUntil, today: todayIn(now()),
      bank: line ? { amount: Number(line.amount), date: text(line.paid_at).slice(0, 10) } : null,
      payments: payments.filter((p) => text(p.description).startsWith(`Nordic payout #${payout.number}:`))
    });
    const notKept = await keep(payout.number, buffer);
    if (notKept) plan.warnings.push(notKept);
    return { payout, plan, invoices };
  }

  // What a preview read, used once by Book within ten minutes.
  const gathered = new Map();
  const keyOf = (buffer) => crypto.createHash("sha1").update(buffer).digest("hex");

  async function preview(buffer) {
    const result = await gather(buffer);
    for (const [key, hit] of gathered) if (Date.now() - hit.at > 10 * 60_000) gathered.delete(key);
    gathered.set(keyOf(buffer), { at: Date.now(), result });
    return result.plan;
  }

  async function gatherForBooking(buffer) {
    const key = keyOf(buffer);
    const hit = gathered.get(key);
    gathered.delete(key);
    return hit && Date.now() - hit.at <= 10 * 60_000 ? hit.result : gather(buffer);
  }

  /* ---- every payout and how far it is ---- */

  let cache = null;
  let reading = null;

  async function readOverview() {
    const listed = hasApi
      ? await nordic("/payouts").then((r) => r.json()).catch((err) => ({ error: err.message }))
      : { error: "NORDIC_API_KEY is not set on this service: only payouts that are on the bank are listed, and their PDFs have to be dropped here." };
    const all = await paymentsSince(NORDIC_OVERVIEW_FROM);
    const unbooked = new Set((await paymentsSince(NORDIC_OVERVIEW_FROM, "unbooked")).map((p) => String(p.id)));
    const invoices = new Map((await rompslomp.invoicesOfContact(NORDIC_CONTACT, INVOICE_PAGES)).map((i) => [text(i.invoice_number), i]));
    if (files?.configured) for (const number of await files.numbers().catch(() => new Set())) pdfsHere.add(number);

    const payouts = new Map();
    const of = (number) => {
      if (!payouts.has(number)) payouts.set(number, { number, date: "", amount: null, orders: 0, bank: null, bank_date: "", bank_booked: false, payments: 0, settled: 0, invoices: 0, open_invoices: 0, booked: 0, booked_open: 0 });
      return payouts.get(number);
    };

    for (const p of Array.isArray(listed) ? listed : []) {
      const number = payoutId(p.id);
      if (!number) continue;
      // Their times are UTC without saying so.
      const stamp = /Z$|[+-]\d{2}:?\d{2}$/.test(text(p.timestamp)) ? p.timestamp : `${text(p.timestamp)}Z`;
      Object.assign(of(number), { date: amsterdamDay(stamp), amount: round2(p.amount?.amount ?? p.amount), orders: (p.order_numbers || []).length });
    }

    for (const p of all) {
      const description = text(p.description);
      const ours = description.match(/^Nordic payout #([0-9a-f]{8}):/);
      if (ours) {
        const row = of(ours[1]);
        row.payments += 1;
        row.settled = round2(row.settled + Number(p.amount));
        const invoice = invoices.get(description.match(/\b(KC\d{6}-\d+)\b/)?.[1]);
        if (invoice) {
          row.invoices += 1;
          if (cents(invoice.open_amount)) row.open_invoices += 1;
        }
      } else if (isBank(p)) {
        const number = nordicPayoutOfBankLine(description);
        if (!number) continue;
        const row = of(number);
        row.bank = round2(p.amount);
        row.bank_date = text(p.paid_at).slice(0, 10);
        row.bank_booked = !unbooked.has(String(p.id));
        if (!row.date) row.date = row.bank_date;
      }
    }

    // Invoices booked before the money came carry their payout in the description.
    for (const invoice of invoices.values()) {
      const number = text(invoice.description).match(/payout #([0-9a-f]{8})\)/)?.[1];
      if (!number || isCredit(invoice)) continue;
      const row = of(number);
      row.booked += 1;
      if (cents(invoice.open_amount)) row.booked_open += 1;
    }

    const today = todayIn(now());
    const list = [...payouts.values()]
      .sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number))
      .map((row) => ({
        ...row,
        pdf: hasApi || pdfsHere.has(row.number),
        // Nordic's transfer takes a day or two; after three it is late.
        late: row.bank === null && plusDays(row.date || today, 3) < today,
        invoices: row.invoices || row.booked,
        open_invoices: row.invoices ? row.open_invoices : row.booked_open,
        status: row.bank === null
          ? (row.booked ? (plusDays(row.date || today, 3) < today ? "booked_late" : "booked_unpaid") : plusDays(row.date || today, 3) < today ? "late" : "on_its_way")
          : !row.payments || cents(row.settled) !== cents(row.bank)
            ? (row.payments || !row.bank_booked ? "to_book" : "by_hand")
            : !row.bank_booked ? "bank_line" : row.open_invoices ? "link" : "done"
      }));

    const data = {
      since: NORDIC_OVERVIEW_FROM,
      payouts: list,
      next: list.find((r) => r.status === "to_book")?.number || "",
      // Payouts not on the bank and not booked yet: they can be booked already.
      unbooked: list.filter((r) => ["late", "on_its_way"].includes(r.status)).map((r) => r.number),
      api: hasApi,
      note: Array.isArray(listed) ? "" : listed.error || "Nordic's payouts could not be read.",
      at: now().toISOString()
    };
    cache = { at: Date.now(), data };
    return data;
  }

  function refresh() {
    if (!reading) reading = readOverview().finally(() => { reading = null; });
    return reading;
  }

  async function overview({ fresh = false } = {}) {
    ready();
    if (fresh) pages.clear();
    if (fresh || !cache) return refresh();
    if (Date.now() - cache.at > 5 * 60_000) refresh().catch((err) => console.error("[nordic payouts] overview:", err.message));
    return { ...cache.data, refreshing: Boolean(reading) };
  }

  /* ---- booking ---- */

  async function run(buffer, job) {
    const { plan, invoices } = await gatherForBooking(buffer);
    job.number = plan.number;
    const log = (line) => job.log.push(line);
    const todos = job.todos;
    if (!plan.bookable) throw new PayoutError(`Not booked: ${plan.problems.join(" ")}`);

    const contact = await rompslomp.getContact(NORDIC_CONTACT);
    if (!contact) throw new PayoutError("Hendil ApS is not in Rompslomp anymore.", 502);
    if (!text(contact.vat_number) && plan.rows.some((r) => r.kind === "sale" && !r.invoice && planFor(r.new_invoice.vat_type)?.withVatNumber)) {
      throw new PayoutError("Hendil ApS has no VAT number in Rompslomp, a VAT 0% invoice needs it.");
    }

    const documents = new Map(); // kind:ref → document number
    const journals = new Set((await rompslomp.recentJournals(3).catch(() => [])).map((j) => text(j.description)));

    for (const row of plan.rows) {
      job.step = row.order_id || row.ref;

      if (row.kind === "sale" && row.invoice) {
        documents.set(`sale:${row.ref}`, row.invoice.number);
        if (row.airtable) {
          await airtable.update(ORDERS, row.record_id, row.airtable, { typecast: true });
          log(`${row.order_id}: Airtable now says ${row.invoice.number}, Invoiced.`);
        }
      } else if (row.kind === "sale") {
        let invoice = await rompslomp.findInvoice(row.record_id);
        if (!invoice) invoice = await rompslomp.createInvoice(nordicInvoiceBody({ row, contact, payoutNumber: plan.number }));
        if (invoice.status !== "published" || !invoice.invoice_number) invoice = await rompslomp.publishInvoice(invoice.id);
        if (cents(invoice.price_with_vat) !== cents(row.price)) {
          throw new PayoutError(`${invoice.invoice_number} came out at ${euro(invoice.price_with_vat)}, Nordic paid ${euro(row.price)}. Stopped before paying it.`, 502);
        }
        documents.set(`sale:${row.ref}`, invoice.invoice_number);
        await airtable.update(ORDERS, row.record_id, {
          "Rompslomp Invoice ID": String(invoice.id),
          "Rompslomp Invoice Number": text(invoice.invoice_number),
          "Bookkeeping Status": "Invoiced",
          "Invoice Sent At": now().toISOString()
        }, { typecast: true });
        log(`${row.order_id}: ${invoice.invoice_number}, ${euro(row.price)}, ${row.new_invoice.route}, dated ${invoice.date || row.new_invoice.date}.`);

        const description = `Voorraadcorrectie ${invoice.invoice_number}`;
        if (!(row.new_invoice.cost > 0)) {
          todos.push(`Book the Voorraadcorrectie of ${invoice.invoice_number} (${row.order_id}) by hand: the unit has no purchase price.`);
        } else if (!journals.has(description)) {
          const journal = await rompslomp.createJournal(nordicJournalBody({ row, invoiceNumber: invoice.invoice_number }));
          journals.add(description);
          if (journal?.id) await airtable.update(ORDERS, row.record_id, { "Rompslomp Journal Entry ID": String(journal.id) }, { typecast: true });
          log(`${description}: ${euro(row.new_invoice.cost)}.`);
        }
      } else if (row.kind === "correction") {
        let credit = row.credit ? invoices.find((i) => String(i.id) === String(row.credit.id)) : null;
        if (!credit) credit = await rompslomp.findInvoice(row.credit_reference);
        if (!credit) {
          const original = await rompslomp.getInvoice(row.original.id);
          credit = await rompslomp.createInvoice(creditInvoiceBody({ original, reference: row.credit_reference, now: now() }));
          todos.push(`${row.order_id}: credit made here, not by the Returns flow - check the pair's stock (Voorraadcorrectie back) on its return.`);
        }
        if (credit.status && credit.status !== "published") credit = await rompslomp.publishInvoice(credit.id);
        documents.set(`correction:${row.ref}`, credit.invoice_number);
        await airtable.update(ORDERS, row.record_id, { "Rompslomp Credit Invoice Number": text(credit.invoice_number) }, { typecast: true });
        log(`${row.order_id}: credit ${credit.invoice_number} for ${row.original.number}.`);

        const flow = returnsFlow?.();
        const rets = flow ? (await flow.list({ view: "all", q: row.ref }).catch(() => [])).filter((r) => text(r.marketplace_order_id).split(":")[0] === row.ref) : [];
        for (const ret of rets) {
          for (const t of (ret.todo || []).filter((t) => t.kind === "marketplace_settle" && !t.done)) {
            await flow.tick(ret.id, t.id, true, plan.tag);
            log(`RET-${ret.return_number}: "settle with the marketplace" ticked.`);
          }
        }
      }
    }

    job.step = "fee expense";
    const there = plan.expense || await feeExpenseOf(plan);
    if (there) {
      if (cents(there.total) !== cents(plan.totals.fees_booked)) throw new PayoutError(`The fee expense of this payout is in Rompslomp at ${euro(there.total)}, it should be ${euro(plan.totals.fees_booked)}.`, 502);
      log(`Fee expense ${there.number || there.invoice_number || there.id} was there already.`);
    } else if (cents(plan.totals.fees_booked)) {
      // Hendil was only a customer until the first fees.
      if (contact.is_supplier === false) {
        await rompslomp.updateContact(NORDIC_CONTACT, { contact: { is_supplier: true } });
        log("Hendil ApS is now a supplier in Rompslomp too.");
      }
      const made = await rompslomp.createExpense(nordicFeeExpenseBody({ plan }));
      const total = expenseTotal(made);
      log(`Fee expense ${made.invoice_number || made.id}: ${euro(total)}, ${plan.fee_lines.length} fee${plan.fee_lines.length === 1 ? "" : "s"} without VAT.`);
      if (cents(total) !== cents(plan.totals.fees_booked)) {
        throw new PayoutError(`The fee expense came out at ${euro(total)}, it should be ${euro(plan.totals.fees_booked)}. Correct or delete it in Rompslomp, then book this payout again.`, 502);
      }
    }

    if (plan.awaiting_bank) {
      log(`Not on the bank yet: no Kruisposten payments. The invoices stay open until this payout is booked again with its money in.`);
      return plan;
    }

    job.step = "Kruisposten";
    const done = new Set((await paymentsSince(plusDays(plan.date, -3))).map((p) => text(p.description)).filter((d) => d.startsWith(`${plan.tag}:`)));
    let made = 0;
    for (const s of plan.settle) {
      const description = paymentText(plan, s, documents.get(`${s.kind}:${s.ref}`));
      if (done.has(description)) continue;
      await rompslomp.createPayment({ amount: s.amount, description, accountId: KRUISPOSTEN.id, accountPath: KRUISPOSTEN.path, paidAt: plan.date });
      done.add(description);
      made += 1;
    }
    log(`${made} Kruisposten payment${made === 1 ? "" : "s"} (${plan.settle.length} in all), together ${euro(plan.totals.settled)}.`);
    if (cents(plan.totals.difference)) todos.push(`The bank line is ${euro(Math.abs(plan.totals.difference))} off this payout: book the line and that difference by hand.`);
    return plan;
  }

  function book(buffer, { by = "" } = {}) {
    ready();
    const busy = [...jobs.values()].find((j) => j.state === "running");
    if (busy) throw new PayoutError(`Payout #${busy.number || "…"} is being booked; wait for it to finish.`);

    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const job = { id, by, state: "running", number: "", step: "reading the PDF", log: [], todos: [], error: "", started_at: now().toISOString() };
    jobs.set(id, job);
    for (const [key, old] of jobs) if (old.state !== "running" && Date.now() - Date.parse(old.started_at) > 6 * 3600_000) jobs.delete(key);

    pages.clear();
    job.promise = run(buffer, job)
      .then((plan) => { job.state = "done"; job.plan = plan; })
      .catch((err) => { job.state = "failed"; job.error = err.message; console.error("[nordic payouts]", err.message); })
      .finally(() => { cache = null; pages.clear(); });
    return job;
  }

  function status(id) {
    const job = jobs.get(text(id));
    if (!job) throw new PayoutError("That booking is not known (the service may have restarted). Check the payout again: what is booked already is found back.", 404);
    const { promise, plan, ...rest } = job;
    return { ...rest, totals: plan?.totals || null };
  }

  async function pdf(value) {
    return { filename: `nordic-payout-${payoutId(value)}.pdf`, pdf: await fetchPdf(value) };
  }

  return { preview, book, status, overview, fetchPdf, pdf, jobs };
}
