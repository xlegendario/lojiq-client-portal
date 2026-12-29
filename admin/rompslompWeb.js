// Rompslomp's web app, for the one thing its API cannot do: book a payment
// on a document (or on Kruisposten), as the bot user ROMPSLOMP_WEB_EMAIL.
//
// The routes, tested 05-11-2026 and 14-11-2026:
//   payments list   /ondernemingen/<slug>/betalingen?payment_account_id=…&search[q]=…
//                   one <tr class="payment"> per payment, its web id in the checkbox
//   pick a document /kosten/pick | /inkomsten/pick?payment_id=…&selection=all&search[q]=…
//                   (remote modal; data-pick-expense / data-pick-earning)
//   link            POST /betalingen/{id}/book  mutation[expense_id] | mutation[earning_id]
//                   answer calls window.nextMutation() when it worked
//   journal         GET /boekingen/new_from_payment?payment_id=… → POST its form
// Web ids are not the API ids, so a payment is found back by date, amount and
// description, and a document by its number, date, amount and "Nog niet betaald".
//
// Never Rompslomp's own "Auto-inboeken" (book_predictions): it proposed the
// wrong supplier for € 110 on 05-11-2026.

import { syncMollieToRompslomp } from "./mollieRompslompSync.js";
import { writeMolliePayouts } from "./molliePayoutBooking.js";
import { BANK_PATHS, KRUISPOSTEN_PATH, batchIdIn, expenseTotal, goatCardCode, indexDocuments, parseBankLine, paymentCodesIn, planLinks, sneakerAskOrderNumber } from "./rompslompLinking.js";

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const text = (v) => (v == null ? "" : String(v)).trim();
const cents = (n) => Math.round(Number(n) * 100);

const WEB = "https://app.rompslomp.nl";
export const COMPANY_SLUG = "payout-by-kickz-caviar-b-v";
const KRUISPOSTEN_LABEL = "Activa • Liquide middelen • Kruisposten";
const KRUISPOSTEN = { id: 950141831, path: KRUISPOSTEN_PATH };
const BANK_LABEL = (p) => (/mollie/.test(text(p.account_path)) ? "Mollie" : /ing_custom/.test(text(p.account_path)) ? "ING" : "Kruisposten");

// ------------------------------------------------------------------ parsing

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", uarr: "↑", darr: "↓", euro: "€" };
export const decode = (value) => text(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (all, code) => {
  if (code[0] === "#") return String.fromCodePoint(code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1)));
  return ENTITIES[code.toLowerCase()] ?? all;
});
export const strip = (html) => decode(text(html).replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
// Rompslomp's API hands "·" back as U+FFFD; the web shows it right.
const sameText = (a, b) => strip(a).replace(/�/g, "·") === strip(b).replace(/�/g, "·");

/** "€ 1.576,21 ↑" → 1576.21, "-€ 100,00" or "… ↓" → negative. */
export function webAmount(value) {
  const s = strip(value);
  const m = s.match(/(-?)\s*€\s*(-?)([\d.]+,\d{2})/);
  if (!m) return null;
  const n = Number(m[3].replace(/\./g, "").replace(",", "."));
  return m[1] || m[2] || /↓/.test(s) ? -n : n;
}

/** The HTML inside a remote modal answer: window.modal.open({"body":"…","name":…}). */
export function modalBody(raw) {
  const s = text(raw);
  const start = s.indexOf("\"body\":\"");
  if (!s.startsWith("window.modal.open(") || start < 0) return s;
  const end = s.lastIndexOf("\",\"name\"");
  try { return JSON.parse(`"${s.slice(start + 8, end > start ? end : undefined)}"`); } catch { return s; }
}

/** Rows of the payments list. */
export function parsePaymentRows(html) {
  return text(html).split(/<tr class="payment"/).slice(1).map((row) => {
    const id = row.match(/id="check(\d+)"/)?.[1] || row.match(/betalingen\/(\d+)\/book/)?.[1] || "";
    const date = row.match(/(\d{2})\/(\d{2})\/(\d{4})/);
    const description = row.match(/<td class="breakable">\s*<strong>([\s\S]*?)<\/strong>/)?.[1] || "";
    const amount = webAmount(row.match(/<strong><span class="currency_amount[^"]*">[^<]*<\/span><\/strong>/)?.[0] || "");
    const left = webAmount(row.match(/Nog in te boeken:\s*<span class="currency_amount[^"]*">[^<]*<\/span>/)?.[0] || "");
    return { id, date: date ? `${date[3]}-${date[2]}-${date[1]}` : "", description: strip(description), amount, left };
  }).filter((r) => r.id);
}

/** What a form Rompslomp opened again says is wrong (or, failing that, its text without the account lists). */
export function formErrors(body) {
  const form = modalBody(body) || text(body);
  const marked = [...form.matchAll(/<(\w+)[^>]*class="[^"]*(?:error|alert|invalid)[^"]*"[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map((m) => strip(m[2].replace(/<select[\s\S]*?<\/select>/gi, " "))).filter(Boolean);
  return [...new Set(marked)].join("; ").slice(0, 300)
    || strip(form.replace(/<select[\s\S]*?<\/select>|<script[\s\S]*?<\/script>/gi, " ")).slice(0, 300);
}

/** Rows of a pick list; kind "expense" or "earning". */
export function parsePickRows(html, kind) {
  const attr = kind === "expense" ? "data-pick-expense" : "data-pick-earning";
  const prefix = kind === "expense" ? "expense_" : "earning_";
  return text(html).split(`<tr id="${prefix}`).slice(1).map((chunk) => {
    const row = chunk.split("</tr>")[0];
    const cells = row.split("<td").slice(1);
    const date = row.match(/(\d{2})\/(\d{2})\/(\d{4})/);
    return {
      id: row.match(new RegExp(`${attr}="(\\d+)"`))?.[1] || "",
      date: date ? `${date[3]}-${date[2]}-${date[1]}` : "",
      number: kind === "earning" ? strip(cells[0]?.match(/<a [^>]*>([^<]*)<\/a>/)?.[1] || "") : "",
      contact: strip(cells[1]?.match(/<a [^>]*>([^<]*)<\/a>/)?.[1] || ""),
      label: strip(row.match(/<td class="truncate">\s*<a [^>]*>([\s\S]*?)<\/a>/)?.[1] || ""),
      status: strip(row.match(/_paid_label_holder">\s*<div class="label[^"]*">([\s\S]*?)<\/div>/)?.[1] || ""),
      // Two amounts: one ex-VAT and the one marked "incl. btw"; the payment pays the latter.
      amount: webAmount(row.match(/<div class="without_vat">([^<]*)<br>\s*incl\. btw/)?.[1]
        || row.match(/<div class="[^"]*">([^<]*)<br>\s*incl\. btw/)?.[1]
        || row.match(/<div class="with_vat">([^<]*)<\/div>/)?.[1] || "")
    };
  }).filter((r) => r.id);
}

// ------------------------------------------------------------------ session

export class RompslompWebError extends Error {}
class Mismatch extends RompslompWebError {}

export function createRompslompWeb({ email, password, slug = COMPANY_SLUG, fetchImpl = fetch }) {
  const configured = Boolean(text(email) && text(password));
  const jar = new Map();
  let csrf = "";
  let loggedIn = false;

  const keepCookies = (response) => {
    const list = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie")].filter(Boolean);
    for (const line of list) {
      const pair = String(line).split(";")[0];
      const i = pair.indexOf("=");
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  };

  async function raw(path, { method = "GET", form = null, xhr = false } = {}) {
    const headers = { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), "User-Agent": "Mozilla/5.0 (Lojiq portal; payment linking)" };
    if (xhr) Object.assign(headers, { "X-Requested-With": "XMLHttpRequest", Accept: "text/javascript, application/javascript, */*; q=0.01" });
    else headers.Accept = "text/html,application/xhtml+xml";
    let body;
    if (form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
      if (csrf) headers["X-CSRF-Token"] = csrf;
      body = new URLSearchParams(form).toString();
    }
    const response = await fetchImpl(`${WEB}${path}`, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(45_000) });
    keepCookies(response);
    const out = await response.text();
    const token = out.match(/<meta name="csrf-token" content="([^"]+)"/)?.[1];
    if (token) csrf = decode(token);
    return { status: response.status, location: response.headers.get("location") || "", body: out };
  }

  async function login() {
    if (!configured) throw new RompslompWebError("Linking needs ROMPSLOMP_WEB_EMAIL and ROMPSLOMP_WEB_PASSWORD on this service.");
    jar.clear();
    const form = await raw("/login");
    const token = decode(form.body.match(/name="authenticity_token" value="([^"]+)"/)?.[1] || "");
    if (!token) throw new RompslompWebError("Rompslomp's login page has no form token.");
    const res = await raw("/login", {
      method: "POST",
      form: { authenticity_token: token, "user[email]": email, "user[password]": password, "user[remember_me]": "0", commit: "Inloggen" }
    });
    // Rails answers 302 or 303; sent back to /login means the password was not taken.
    const where = res.location.replace(/^https?:\/\/[^/]+/, "");
    if (![301, 302, 303].includes(res.status) || /\/login\b/.test(where)) throw new RompslompWebError(`Rompslomp did not accept the bot login (${res.status}${where ? ` to ${where}` : ""}).`);
    const home = await raw(`/ondernemingen/${slug}/betalingen`);
    if (home.status !== 200 || !csrf) throw new RompslompWebError(`The bot user cannot open ${slug} (${home.status}).`);
    loggedIn = true;
  }

  async function page(path, options = {}) {
    if (!loggedIn) await login();
    let res = await raw(path, options);
    if ([301, 302, 303].includes(res.status) && /\/login\b/.test(res.location)) {
      await login();
      res = await raw(path, options);
    }
    if (res.status >= 400) throw new RompslompWebError(`Rompslomp ${options.method || "GET"} ${path.split("?")[0]} gave ${res.status}.`);
    return res;
  }

  const base = `/ondernemingen/${slug}`;

  return {
    configured,
    login,

    async payments(account, q) {
      const res = await page(`${base}/betalingen?payment_account_id=${encodeURIComponent(account)}&search[q]=${encodeURIComponent(q)}`);
      return parsePaymentRows(res.body);
    },

    async pick(kind, paymentId, q, selection = "all") {
      const what = kind === "expense" ? "kosten" : "inkomsten";
      const res = await page(`${base}/${what}/pick?payment_id=${paymentId}&selection=${selection}&search[q]=${encodeURIComponent(q)}`, { xhr: true });
      return parsePickRows(modalBody(res.body), kind);
    },

    /** Link a payment to one document. */
    async book(paymentId, { expenseId = "", earningId = "" }) {
      const form = { authenticity_token: csrf };
      if (expenseId) form["mutation[expense_id]"] = String(expenseId);
      else form["mutation[earning_id]"] = String(earningId);
      const res = await page(`${base}/betalingen/${paymentId}/book`, { method: "POST", form, xhr: true });
      return { ok: /nextMutation\(\)/.test(res.body), body: res.body.slice(0, 400) };
    },

    /**
     * A journal entry from a bank payment for its whole amount: the bank on
     * its own side, `toLabel` (as Rompslomp names the account) on the other.
     */
    async bookToAccount(paymentId, { toLabel = "", toName = "", description, negative = null }) {
      const res = await page(`${base}/boekingen/new_from_payment?payment_id=${paymentId}`, { xhr: true });
      const form = modalBody(res.body);
      const action = decode(form.match(/<form[^>]+action="([^"]*\/boekingen\?[^"]*)"/)?.[1] || "");
      if (!action) throw new RompslompWebError("Rompslomp shows no journal form for this payment.");
      const value = (name) => decode(form.match(new RegExp(`name="${name.replace(/[[\]]/g, "\\$&")}"[^>]*value="([^"]*)"`))?.[1]
        || form.match(new RegExp(`value="([^"]*)"[^>]*name="${name.replace(/[[\]]/g, "\\$&")}"`))?.[1] || "");
      const select = form.match(/<select[^>]+name="transfer\[transfer_lines_attributes\]\[0\]\[account_id\]"[\s\S]*?<\/select>/)?.[0] || "";
      const options = [...select.matchAll(/<option([^>]*)>([^<]*)<\/option>/g)].map((m) => ({ id: m[1].match(/value="(\d+)"/)?.[1] || "", selected: /selected/.test(m[1]), label: decode(m[2]).trim() }));
      const fromId = options.find((o) => o.selected)?.id || "";
      // By its full label, or by its own name ("… • Lening Mollie Capital") when that is one option only.
      const named = toName ? options.filter((o) => o.label.split("•").pop().trim() === toName) : [];
      const toId = (toLabel ? options.find((o) => o.label === toLabel)?.id : named.length === 1 ? named[0].id : "") || "";
      if (!toId && toName) throw new RompslompWebError(`The journal form has ${named.length} accounts named "${toName}".`);
      const amount = Number(value("transfer[transfer_lines_attributes][0][amount]"));
      if (!fromId || !toId || !amount) throw new RompslompWebError(`Journal form incomplete (from ${fromId || "?"}, to ${toId || "?"}, amount ${amount || "?"}).`);

      // is_negative is a hidden "false" followed by a checkbox "true": the
      // payment's own account is credited when money went out. The form
      // shows the amount without its sign and its checkbox cannot be read
      // (04-12-2026: every outgoing line was booked the wrong way round), so
      // the caller passes the payment's sign.
      const bankNegative = negative === null
        ? /name="transfer\[transfer_lines_attributes\]\[0\]\[is_negative\]"[^>]*checked/.test(form) || amount < 0
        : Boolean(negative);
      // Negative means "this account goes down". On a liability or revenue
      // account that is a debit, so it goes the same way as the bank: a loan
      // repaid is less bank and less loan. Elsewhere the two are opposite.
      const toLiability = /^(Passiva|Omzet)\b/.test(options.find((o) => o.id === toId)?.label || "");
      const toNegative = toLiability ? bankNegative : !bankNegative;
      const body = new URLSearchParams();
      for (const [k, v] of [
        ["authenticity_token", csrf],
        ["is_unprocessed_pre_payment", value("is_unprocessed_pre_payment") || "false"],
        ["form_backup_key_hash", value("form_backup_key_hash")],
        ["transfer[description]", description],
        ["transfer[date]", value("transfer[date]")],
        ["transfer[transfer_lines_attributes][0][account_id]", fromId],
        ["transfer[transfer_lines_attributes][0][amount]", String(Math.abs(amount))],
        ["transfer[transfer_lines_attributes][0][is_negative]", "false"],
        ...(bankNegative ? [["transfer[transfer_lines_attributes][0][is_negative]", "true"]] : []),
        ["transfer[transfer_lines_attributes][1][account_id]", toId],
        ["transfer[transfer_lines_attributes][1][amount]", String(Math.abs(amount))],
        ["transfer[transfer_lines_attributes][1][is_negative]", "false"],
        ...(toNegative ? [["transfer[transfer_lines_attributes][1][is_negative]", "true"]] : [])
      ]) body.append(k, v);
      const posted = await page(action, { method: "POST", form: body, xhr: true });
      // Refused: Rompslomp opens the form again, with what is wrong in it.
      const refused = posted.status >= 300 || /window\.modal\.open|has-error|error_explanation|inline-errors/.test(posted.body);
      return { ok: !refused, body: refused ? formErrors(posted.body) : posted.body.slice(0, 400) };
    }
  };
}

// --------------------------------------------------------------------- job

/** Mollie lines that could not be written to Rompslomp, for Dario's list. */
function mollieReview(sync) {
  if (!sync) return [];
  if (sync.error) return [{ payment_id: null, paid_at: new Date().toISOString().slice(0, 10), amount: 0, account: "Mollie", description: "Mollie → Rompslomp", reason: `Mollie lines not written: ${sync.error}` }];
  return (sync.failed || []).map((f) => ({ payment_id: null, paid_at: f.paidAt, amount: f.amount, account: "Mollie", description: f.description, reason: `not written to Rompslomp: ${f.error}` }));
}

const WEB_ACCOUNT = { Kruisposten: "kruisposten", ING: "bank-zakelijk-ing", Mollie: "bank-zakelijk-mollie" };
const RULE_ORDER = ["kruispost_sales", "kruispost_purchase", "woovin_document", "woovin_fees", "nordic_document", "nordic_fees", "bank_invoice", "sneakerask", "bank_expense", "goat_card", "goat_refund", "bank_payment_note", "bank_payment_note_bulk", "woovin_bank", "nordic_bank", "own_transfer", "mollie_document", "mollie_account", "mollie_capital_loan", "mollie_bank"];

/** What to type into the payments search to find this payment back. */
export function searchFor(row) {
  if (row.account === "Kruisposten") return row.description.split(" (")[0].slice(0, 80);
  const bank = parseBankLine(row.description);
  const kenmerk = /^\d{2}-\d{2}-\d{4}/.test(bank.kenmerk) ? "" : bank.kenmerk;
  return (kenmerk || bank.about || goatCardCode(row.description) || row.description).slice(0, 80);
}

/** The web's row for the planned document, or why there is none. */
// twins: how many documents of this run look exactly like this one (same
// text, date and amount; several pairs on one deal), taken: the ones already chosen.
export function choosePick(rows, row, { twins = 1, taken = new Set() } = {}) {
  const t = row.target;
  const expected = round2(t.kind === "invoice" ? t.open : -row.amount);
  const named = rows.filter((r) => t.kind === "invoice"
    ? r.number === t.number
    : (r.label === t.number || r.label.startsWith(`${t.number} `) || r.label.startsWith(`${t.number},`)) && r.date === t.date);
  // Pairs on one deal may have other prices: those rows are other purchases.
  const priced = named.filter((r) => r.amount != null && cents(r.amount) === cents(expected));
  const fit = t.kind !== "invoice" && named.length > 1 && priced.length ? priced : named;
  if (fit.length !== twins) return { error: `${fit.length} rows for ${t.number} on the web` };
  const pick = fit.find((r) => !taken.has(r.id));
  if (!pick) return { error: `no row left for ${t.number} on the web` };
  if (!/^Nog niet betaald/i.test(pick.status)) return { error: `${t.number} shows "${pick.status || "no status"}" on the web` };
  if (pick.amount == null || cents(pick.amount) !== cents(expected)) return { error: `${t.number} is € ${pick.amount} on the web, expected € ${expected.toFixed(2)}` };
  return { pick };
}

/** Airtable: SneakerAsk's Shopify order numbers and Payment Note codes on these lines. */
export async function loadLookups({ airtable, payments }) {
  const shopifyOrder = new Map();
  const paymentCode = new Map();
  const goatOrders = [];
  if (!airtable) return { shopifyOrder, paymentCode, goatOrders };

  const all = async (table, formula, fields) => {
    const out = [];
    let offset = "";
    do {
      const page = await airtable.select(table, { formula, fields, pageSize: 100, offset });
      out.push(...page.records);
      offset = page.offset;
    } while (offset && out.length < 3000);
    return out;
  };
  const quote = (v) => `'${String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

  const numbers = [...new Set(payments.map((p) => {
    const b = parseBankLine(p.description);
    return /sneakerask/i.test(b.name) ? sneakerAskOrderNumber(b.about) : "";
  }).filter(Boolean))];
  for (let i = 0; i < numbers.length; i += 30) {
    const chunk = numbers.slice(i, i + 30);
    const rows = await all("Unfulfilled Orders Log", `OR(${chunk.map((n) => `{Shopify Order Number}&''=${quote(n)}`).join(",")})`,
      ["Order ID", "Shopify Order Number", "Store Name", "Rompslomp Invoice Number"]);
    const seen = new Map();
    for (const r of rows) {
      const f = r.fields || {};
      if (!/sneakerask/i.test([].concat(f["Store Name"] || []).join(","))) continue;
      const n = text(f["Shopify Order Number"]);
      // Two SneakerAsk orders with one number: not certain, so not found.
      seen.set(n, seen.has(n) ? null : { orderId: text(f["Order ID"]), invoiceNumber: text(f["Rompslomp Invoice Number"]) });
    }
    for (const [n, v] of seen) if (v) shopifyOrder.set(n, v);
  }

  const codes = [...new Set(payments.filter((p) => Number(p.amount) < 0).flatMap((p) => {
    const batch = batchIdIn(p.description);
    if (batch) return [batch];
    const b = parseBankLine(p.description);
    return paymentCodesIn(`${b.about} ${b.kenmerk}`);
  }))];
  const first = (v) => text(Array.isArray(v) ? v[0] : v);
  for (const code of codes) {
    const rows = await all("Inventory Units", `FIND(${quote(code)},{Payment Note}&'')`,
      ["Item ID", "Payment Note", "Final Purchase Price", "Ticket Number", "Unfulfilled Orders Log", "Member WTB ID", "External Deal ID", "External Sales Log"]);
    // "2655 (AKA20261805)" or the bare code; "AKA20260808" must not take "AKA20260808-1".
    const exact = rows.filter((r) => new RegExp(`\\(${code}\\)|^${code}$`).test(text(r.fields?.["Payment Note"])));

    // The purchase is booked as "Purchase Order <the order's id>": the order the
    // seller is paid for, which is the Ticket Number. The order link moves on
    // when a pair that came back is sold again (ORD-030764's pair sat on
    // ORD-033591, and the whole batch of 16-12-2026 would have stayed open).
    // Partner stock has an IST- ticket; there the linked order counts.
    const uol = [...new Set(exact.map((r) => first(r.fields["Unfulfilled Orders Log"])).filter(Boolean))];
    const orderIds = new Map();
    for (let i = 0; i < uol.length; i += 40) {
      const chunk = uol.slice(i, i + 40);
      for (const r of await all("Unfulfilled Orders Log", `OR(${chunk.map((id) => `RECORD_ID()=${quote(id)}`).join(",")})`, ["Order ID"])) {
        orderIds.set(r.id, text(r.fields?.["Order ID"]));
      }
    }
    // Partner stock sold on an External Sale has its deal only on the linked
    // External Sales Log row: "Purchase Order EXTD-x", one per pair.
    const esl = [...new Set(exact.filter((r) => !text(r.fields?.["External Deal ID"])).map((r) => first(r.fields["External Sales Log"])).filter(Boolean))];
    const dealIds = new Map();
    for (let i = 0; i < esl.length; i += 40) {
      const chunk = esl.slice(i, i + 40);
      for (const r of await all("External Sales Log", `OR(${chunk.map((id) => `RECORD_ID()=${quote(id)}`).join(",")})`, ["External Deal ID"])) {
        dealIds.set(r.id, text(r.fields?.["External Deal ID"]));
      }
    }
    paymentCode.set(code, exact.map((r) => {
      const f = r.fields || {};
      const ticket = text(f["Ticket Number"]).match(/^(?:ORD|POFF|EXTD|MWTB|EORD)-\d+$/)?.[0];
      const orderId = ticket || orderIds.get(first(f["Unfulfilled Orders Log"])) || first(f["Member WTB ID"]) || text(f["External Deal ID"]) || dealIds.get(first(f["External Sales Log"])) || "";
      return { unit: text(f["Item ID"]), orderId, price: Number(f["Final Purchase Price"] || 0) };
    }));
  }

  // What the runner bought on GOAT, with the minute it did.
  // For a refund that is the purchase weeks before it.
  const goatSince = payments.filter((p) => goatCardCode(p.description))
    .map((p) => Date.parse(text(p.paid_at).slice(0, 10)) - (Number(p.amount) < 0 ? 7 : 65) * 86_400_000).sort((a, b) => a - b);
  if (goatSince.length) {
    const since = new Date(goatSince[0]).toISOString();
    for (const r of await all("Unfulfilled Orders Log", `AND({GOAT Order Number}&''!='',IS_AFTER({GOAT Purchased At},${quote(since)}))`, ["Order ID", "GOAT Purchased At", "GOAT Final Price"])) {
      const at = Date.parse(text(first(r.fields?.["GOAT Purchased At"])));
      const price = Number(first(r.fields?.["GOAT Final Price"]) || 0);
      if (at && price > 0) goatOrders.push({ orderId: text(r.fields["Order ID"]), at, price });
    }
  }

  return { shopifyOrder, paymentCode, goatOrders };
}

const WAITING_FOR_PAIR = ["GOAT Processing", "Allocated", "Found", "Found & Tracked"];

/**
 * GOAT paid a purchase back in full and the order still waits for the pair:
 * the order says so in its Purchase fields, and the after-order service
 * (stockx-autobid backend, purchaseCancels.js) cancels it from there.
 */
export async function markRefunded({ airtable, refunds, now = new Date().toISOString() }) {
  const marked = [];
  for (const refund of refunds) {
    if (!/^ORD-\d+$/.test(refund.orderId)) continue;
    const { records } = await airtable.select("Unfulfilled Orders Log", {
      formula: `{Order ID}='${refund.orderId}'`, pageSize: 2, offset: "",
      fields: ["Order ID", "Fulfillment Status", "Purchase Marketplace", "Purchase Status", "StockX Order Number"]
    });
    if (records.length !== 1) continue;
    const f = records[0].fields || {};
    if (!WAITING_FOR_PAIR.includes(text(f["Fulfillment Status"]))) continue;
    // Another pair is on its way (StockX), or it is marked already.
    if (text(f["StockX Order Number"]) || text(f["Purchase Marketplace"]) === "StockX") continue;
    if (["REFUNDED", "CANCELLED"].includes(text(f["Purchase Status"]))) continue;
    await airtable.update("Unfulfilled Orders Log", records[0].id, {
      "Purchase Marketplace": "GOAT",
      "Purchase Status": "REFUNDED",
      "Purchase Status Title": `GOAT paid € ${refund.amount.toFixed(2)} back on ${refund.paid_at} (${refund.code})`,
      "Purchase Status Since": now
    });
    marked.push(refund.orderId);
  }
  return marked;
}

/**
 * Read (API + Airtable), plan, and unless dry, link through the web.
 * deps: rompslomp (createRompslomp: read), web (createRompslompWeb), airtable (select)
 */
// verify: look everything up on the web (login, payment, document) but book nothing.
export async function runLinking({ deps, dry = true, verify = false, limit = Infinity, rules = null, ids = null, log = () => {}, progress = async () => {} }) {
  const report = (state) => Promise.resolve().then(() => progress(state)).catch((err) => log(`progress not saved: ${err.message}`));
  const { rompslomp, web, airtable } = deps;
  const started = Date.now();

  const readAll = async (path, key, until = "") => {
    const out = [];
    for (let page = 1; page <= 400; page++) {
      const rows = (await rompslomp.read(`${path}&page=${page}&per_page=100`))?.[key] || [];
      out.push(...rows);
      const last = text(rows.at(-1)?.date || rows.at(-1)?.paid_at).slice(0, 10);
      if (rows.length < 100 || (until && last && last < until)) break;
    }
    return out;
  };
  const back = (day, days) => new Date(Date.parse(day) - days * 86_400_000).toISOString().slice(0, 10);

  // The Mollie Business Account's lines first, so this run can link them.
  let mollieSync = null;
  if (deps.mollie) {
    mollieSync = await syncMollieToRompslomp({ mollie: deps.mollie, rompslomp, dry, log })
      .catch((err) => { log(`mollie sync failed: ${err.message}`); return { error: err.message }; });
  }

  const unbooked = await readAll("/payments?selection=unbooked", "payments");
  const ours = unbooked.filter((p) => [KRUISPOSTEN_PATH, ...BANK_PATHS].includes(text(p.account_path)));
  const oldest = ours.map((p) => text(p.paid_at).slice(0, 10)).filter((d) => d >= "2025-01-01").sort()[0] || new Date().toISOString().slice(0, 10);
  const since = back(oldest, 120) < "2025-09-01" ? "2025-09-01" : back(oldest, 120);

  // One after the other: Rompslomp answers 429 to a burst.
  const invoices = await readAll("/sales_invoices?selection=all", "sales_invoices", since);
  const expenses = await readAll("/expenses?selection=all", "expenses", since);
  const unpaidExpenses = await readAll("/expenses?selection=unpaid", "expenses");
  const allPayments = await readAll("/payments?selection=all", "payments", back(oldest, 30));
  log(`read ${unbooked.length} unbooked payments, ${invoices.length} invoices and ${expenses.length} expenses since ${since}`);

  const lookups = await loadLookups({ airtable, payments: ours });
  const docs = indexDocuments({ invoices, expenses, unpaidExpenseIds: new Set(unpaidExpenses.map((e) => e.id)) });

  // Mollie payouts: their Kruisposten payments first, so this run links them
  // (admin/molliePayoutBooking.js). Dry: only planned, shown in the plan.
  let payouts = null;
  if (deps.molliePayouts) {
    payouts = await writeMolliePayouts({ deps: { ...deps.molliePayouts, rompslomp }, unbooked: ours, allPayments, docs, kruisposten: KRUISPOSTEN, dry, log })
      .catch((err) => { log(`mollie payouts failed: ${err.message}`); return { made: [], review: [], error: err.message }; });
    ours.push(...payouts.made);
    allPayments.push(...payouts.made);
  }
  const plan = planLinks({ payments: ours, allPayments, docs, lookups });
  if (payouts) plan.review.unshift(...payouts.review.map(({ payment, reason }) => ({
    payment_id: payment.id, paid_at: text(payment.paid_at).slice(0, 10), amount: Number(payment.amount), account: BANK_LABEL(payment), description: text(payment.description), reason
  })), ...(payouts.error ? [{ payment_id: "", paid_at: "", amount: 0, account: "", description: "", reason: `Mollie payouts not written: ${payouts.error}` }] : []));

  // GOAT refunds are booked only once the GOAT cancel flow is live
  // (GOAT_CANCEL_MODE); until then the list says where each would go.
  if (!deps.goatRefunds) {
    for (const row of plan.link.filter((r) => r.rule === "goat_refund")) plan.review.push({ ...row, reason: `Preview: this GOAT refund would be linked to ${row.target.number}` });
    plan.link = plan.link.filter((r) => r.rule !== "goat_refund");
  }

  const wanted = plan.link
    .filter((r) => !rules || rules.includes(r.rule))
    .filter((r) => !ids || ids.includes(String(r.payment_id)))
    .sort((a, b) => RULE_ORDER.indexOf(a.rule) - RULE_ORDER.indexOf(b.rule) || a.paid_at.localeCompare(b.paid_at));

  if (!dry && airtable?.update && plan.refunds.length) {
    await markRefunded({ airtable, refunds: plan.refunds })
      .then((marked) => log(`GOAT refunds: ${plan.refunds.length} not cancelled yet, marked ${marked.join(", ") || "none"}`))
      .catch((err) => log(`GOAT refunds not marked: ${err.message}`));
  }

  const linked = [];
  const failed = [];
  // Booked, but Dario looks once: a bulk payment that came short.
  const checks = [];
  const byRule = wanted.reduce((m, r) => ((m[r.rule] = (m[r.rule] || 0) + 1), m), {});
  await report({ planned: wanted.length, by_rule: byRule, review: plan.review, skipped: plan.skipped });

  /*
   * One bank payment for many purchases (a Payment Note code): every
   * purchase is found on the web before the first is booked, and after each
   * booking the payment must have exactly that purchase less left to book.
   * Anything else stops this payment, and every other bulk payment this run.
   */
  let bulkStopped = "";
  async function bookMany(row, payment) {
    if (bulkStopped) throw new Mismatch(`not tried: ${bulkStopped}`);
    const look = (x) => `${x.number}|${x.date}|${cents(x.total)}`;
    // A run stopped half-way: the first purchases are paid and add up to
    // exactly what this payment already booked; the rest is still open.
    const booked = round2(Number(row.amount) - Number(payment.left));
    let start = 0;
    if (cents(booked) !== 0) {
      let sum = 0;
      while (start < row.target.items.length && cents(sum) < cents(-booked)) sum = round2(sum + row.target.items[start++].total);
      if (cents(sum) !== cents(-booked)) throw new Mismatch(`${row.target.number}: € ${-booked} already booked, not the first purchases`);
      for (const item of row.target.items.slice(0, start)) {
        if (row.target.items.filter((x) => look(x) === look(item)).length > 1) throw new Mismatch(`${row.target.number}: ${item.number} booked half-way, it has a twin`);
        const rows = (await web.pick("expense", payment.id, item.number, "all")).filter((r) => r.label === item.number && r.date === item.date);
        if (rows.length !== 1 || /^Nog niet betaald/i.test(rows[0].status)) throw new Mismatch(`${row.target.number}: € ${-booked} already booked, but ${item.number} is not paid`);
      }
    }
    const rest = row.target.items.slice(start);
    const picks = [];
    const taken = new Set();
    for (const item of rest) {
      const twins = rest.filter((x) => look(x) === look(item)).length;
      const choice = choosePick(await web.pick("expense", payment.id, item.number, "all"), { amount: -item.total, target: item }, { twins, taken });
      if (!choice.pick) throw new Mismatch(`${row.target.number}: ${choice.error}`);
      taken.add(choice.pick.id);
      picks.push({ item, pick: choice.pick });
    }
    if (verify) return { ok: true };
    let left = payment.left;
    for (const [i, { item, pick }] of picks.entries()) {
      await web.book(payment.id, { expenseId: pick.id });
      // Rompslomp answers a part booking with the form again, not with
      // nextMutation(): what the payment has left to book is the proof.
      const now = (await web.payments(WEB_ACCOUNT[row.account], searchFor(row))).find((r) => r.id === payment.id);
      // Paid short: the last purchase takes what is left and stays open for the difference.
      const expected = Math.min(0, round2(left + item.total));
      if ((expected !== 0 && !now) || cents(now?.left ?? 0) !== cents(expected)) {
        bulkStopped = `bulk booking stopped after ${row.reference}`;
        throw new RompslompWebError(`${row.reference}: booked ${start + i} of ${row.target.items.length}, then ${item.number} left € ${now?.left ?? 0} to book, expected € ${expected.toFixed(2)}. Check this payment in Rompslomp.`);
      }
      left = expected;
    }
    // Paid short: the last purchase stays open for the difference, for Dario
    // to look at and book himself (never booked here, his choice 01-12-2026).
    return { ok: true, last: picks.at(-1).item.number };
  }

  // An accepted GOAT offer is charged a little more than GOAT's order says:
  // the purchase becomes what was paid, then the payment fits it to the cent.
  async function setExpense(target, { from, to }) {
    const line = (await rompslomp.getExpense(target.id))?.invoice_lines || [];
    if (line.length !== 1 || cents(Number(line[0].price_per_unit)) !== cents(from) || Number(line[0].quantity) !== 1 || Number(line[0].vat_rate || 0) !== 0) {
      throw new Mismatch(`${target.number} is no longer one line of € ${from.toFixed(2)}`);
    }
    const now = await rompslomp.updateExpense(target.id, { expense: { invoice_lines: [{ id: line[0].id, price_per_unit: to.toFixed(2) }] } });
    if (cents(expenseTotal(now)) !== cents(to)) throw new RompslompWebError(`${target.number} was not set to € ${to.toFixed(2)}`);
  }

  if (!dry || verify) {
    if (!web?.configured) throw new RompslompWebError("Linking needs ROMPSLOMP_WEB_EMAIL and ROMPSLOMP_WEB_PASSWORD on this service.");
    // Per rule, and per account booked to: one kind that always fails (the Mollie loan, 05–15-12-2026)
    // must not keep the others from being tried.
    const streaks = new Map();
    const kindOf = (row) => `${row.rule}:${row.target.label || ""}`;
    for (const row of wanted) {
      if (linked.length >= limit) break;
      if ((streaks.get(kindOf(row)) || 0) >= 5) { failed.push({ ...row, reason: "not tried: 5 payments of this kind failed in a row" }); continue; }
      try {
        const found = (await web.payments(WEB_ACCOUNT[row.account], searchFor(row)))
          .filter((r) => r.date === row.paid_at && cents(r.amount) === cents(row.amount) && sameText(r.description, row.description));
        if (found.length !== 1) throw new Mismatch(`${found.length} matching payments on the web`);
        const payment = found[0];
        // A bulk payment may be half-way from a stopped run; bookMany checks that.
        const partly = row.target.kind === "expenses" && payment.left != null && Math.sign(payment.left) === Math.sign(row.amount) && Math.abs(payment.left) < Math.abs(row.amount);
        if (payment.left == null || (cents(payment.left) !== cents(row.amount) && !partly)) throw new Mismatch(`the payment has € ${payment.left} left to book on the web`);

        let result;
        if (row.target.kind === "expenses") {
          result = await bookMany(row, payment);
        } else if (verify) {
          if (row.target.kind !== "account") {
            const kind = row.target.kind === "invoice" ? "earning" : "expense";
            const choice = choosePick(await web.pick(kind, payment.id, row.target.number, "all"), row.adjust ? { ...row, amount: -row.adjust.from } : row);
            if (!choice.pick) throw new Mismatch(choice.error);
          }
          result = { ok: true };
        } else if (row.target.kind === "account") {
          const negative = Number(row.amount) < 0;
          result = await web.bookToAccount(payment.id, row.target.label
            ? { toName: row.target.label, description: row.reference.replace(/ \(.*$/, ""), negative }
            : { toLabel: KRUISPOSTEN_LABEL, description: row.reference.replace(/ \(.*$/, ""), negative });
          // The web taking the journal is no proof: the payment must have
          // nothing left to book now.
          if (result.ok) {
            // The list holds what is still to book: a payment booked in full is gone from it.
            const after = (await web.payments(WEB_ACCOUNT[row.account], searchFor(row))).find((r) => r.id === payment.id);
            if (after && cents(after.left ?? row.amount) !== 0) {
              throw new RompslompWebError(`Rompslomp took the journal, but the payment has € ${after.left ?? "?"} left: ${strip(result.body).slice(0, 160)}`);
            }
          }
        } else {
          if (row.adjust) await setExpense(row.target, row.adjust);
          const kind = row.target.kind === "invoice" ? "earning" : "expense";
          const choice = choosePick(await web.pick(kind, payment.id, row.target.number, "all"), row);
          if (!choice.pick) throw new Mismatch(choice.error);
          result = await web.book(payment.id, kind === "expense" ? { expenseId: choice.pick.id } : { earningId: choice.pick.id });
        }
        if (!result.ok) throw new RompslompWebError(`Rompslomp did not confirm: ${strip(result.body).slice(0, 300)}`);
        linked.push({ ...row, web_payment_id: payment.id });
        if (row.target.difference && !verify) checks.push({ ...row, check: true, reason: `Linked, but € ${row.target.difference.toFixed(2)} short of its units: ${result.last || "the last purchase"} still has € ${row.target.difference.toFixed(2)} open. Check the units with Payment Note ${row.target.code}, then book the difference yourself.` });
        streaks.set(kindOf(row), 0);
      } catch (err) {
        // A document that does not look as planned is that payment's own
        // problem; anything else (login, errors, no confirmation) may be all
        // of them, so five of those in a row stop that kind.
        if (!(err instanceof Mismatch)) streaks.set(kindOf(row), (streaks.get(kindOf(row)) || 0) + 1);
        failed.push({ ...row, reason: err.message });
      }
      if ((linked.length + failed.length) % 25 === 0) await report({ done_count: linked.length + failed.length, linked, failed, review: [...checks, ...plan.review] });
    }
    log(`linked ${linked.length}, failed ${failed.length}`);
  }

  return {
    dry,
    verify,
    at: new Date().toISOString(),
    seconds: Math.round((Date.now() - started) / 1000),
    planned: wanted.length,
    by_rule: byRule,
    linked,
    failed,
    review: [...checks, ...mollieReview(mollieSync), ...plan.review],
    skipped: plan.skipped,
    mollie: mollieSync && { written: mollieSync.written?.length || 0, failed: mollieSync.failed?.length || 0, error: mollieSync.error || "" },
    plan: dry && !verify ? wanted : undefined
  };
}
