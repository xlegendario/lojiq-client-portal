// Linking Rompslomp payments to their documents.
//
// Rompslomp's API can create payments but cannot say which invoice or expense
// a payment pays; that is only possible through their web app. This module
// decides, from API data alone, which unbooked payment pays which document,
// and only when that is certain:
//
//   1. Kruisposten payments made by our own flows. Their description names
//      the one document they pay:
//        "Kruispost ORD-x: KC… (factuur … tegen credit …)"          sales
//        "Kruispost ORD-x: Purchase Order ORD-y (inkoop … tegen credit …)"
//        "Woovin payout #N: KC… (ORD-x)" / "Woovin payout #N: kosten payout invoice #N"
//   2. Bank lines with one reference to one open document, the amount equal
//      to the cent and the name on the bank line matching the contact:
//        incoming   an invoice number (also written "KC202610 2220"), an
//                   order id on its invoice, or SneakerAsk's Shopify order
//                   number (".176299") looked up through the order
//        outgoing   "ORD-x" (or POFF/EXTD/MWTB/EORD) → expense
//                   "Purchase Order ORD-x"; a Payment Note code → the units
//                   paid with it → their one expense
//        "Nordic payout #id: KC… (ORD-x)" / "Nordic payout #id: kosten payout invoice #id"
//   3. Woovin and Nordic payout bank lines: booked to Kruisposten when the Kruisposten
//      payments of that payout add up to the bank line.
//
// Everything that has a reference of ours but fails one of these checks goes
// on the review list, with the reason; nothing is ever guessed. Lines without
// any reference of ours (card payments, PayPal, Mollie, …) are left alone.
//   6. GOAT card payments (29-12-2026): "G* GOAT66156686" has no reference of
//      ours, so the amount decides: the one open GOAT purchase of exactly that
//      amount, booked around the day it was paid. Two of them, or two payments
//      for one purchase → review.
//      ING also has the time of the payment, and the runner's purchases have
//      theirs in Airtable: the bank is always 3 to 4 minutes later (27 of 27
//      checked). An accepted offer is charged up to 1% more than GOAT's own
//      order says; such a purchase is found by its time and set to what was
//      really paid before it is linked ("adjust").
//   5. Mollie payouts (04-12-2026): admin/molliePayoutBooking.js writes a
//      Kruisposten payment per invoice, the costs and the Mollie Capital
//      repayment ("Mollie payout <ref>: …"); those are linked here to their
//      invoice or account, and the bank line to Kruisposten once they add up.
//      The loan itself (Funding for MollieCapital) → Lening Mollie Capital.
//   4. The Mollie Business Account (04-12-2026) is a bank like ING: its lines
//      go through 2. and 3. as well, and money between it and ING is booked
//      on Kruisposten on both sides.

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const text = (v) => (v == null ? "" : String(v)).trim();
const cents = (n) => Math.round(Number(n) * 100);

export const KRUISPOSTEN_PATH = "activa.liquid_assets.kruisposten_custom";
// Rompslomp account names the Mollie payout lines are booked to.
const MOLLIE_ACCOUNTS = { kosten: "Mollie fees", "aflossing Mollie Capital": "Lening Mollie Capital", "rente Mollie Capital": "Rente lasten" };
// A bulk payment up to this much short of its units is still linked; the
// difference stays open and goes on Dario's list (his choice, 01-12-2026).
export const BULK_DIFFERENCE_MAX = 25;
export const ING_PATH = "activa.liquid_assets.bank_zakelijk_ing_custom";
// The Mollie Business Account (04-12-2026), its lines written by
// admin/mollieRompslompSync.js in ING's format, so they are read the same way.
export const MOLLIE_PATH = "activa.liquid_assets.bank_zakelijk_mollie_custom";
export const BANK_PATHS = [ING_PATH, MOLLIE_PATH];
// Our own accounts: money between them is booked on Kruisposten on both sides.
export const OWN_IBANS = { [ING_PATH]: "NL21INGB0109644271", [MOLLIE_PATH]: "NL05MLLE0817906495" };

// A GOAT card payment reaches the bank up to a few days after the purchase
// was booked (weekends); the purchase is booked the same day, or just past it.
const GOAT_DAYS_BEFORE = 5;
const GOAT_DAYS_AFTER = 1;
const DAY_MS = 86_400_000;
// The runner's purchase and its bank line: minutes apart, and how far the
// amounts may differ.
const GOAT_MINUTES = 10;
const GOAT_DIFFERENCE = 0.015;
// GOAT cancels some orders only after three weeks.
const GOAT_REFUND_DAYS = 60;
const dayOf = (v) => Date.parse(text(v).slice(0, 10));

/** GOAT's code on a card payment, "" when it is none: ING "G* GOAT66156686 G* GOAT… LOS ANGELES", Mollie "Naam: G* GOAT810#62366Omschrijving: …". */
export const goatCardCode = (description) => text(description).match(/^(?:Naam:\s*)?G\*\s*(GOAT[\d#]+)/i)?.[1] || "";

/** "Datum: 26-12-2026 Tijd: 10:36" on an ING card line, in ms; GOAT's terminal writes US Central time. */
export function cardTime(description) {
  const m = text(description).match(/Datum: (\d{2})-(\d{2})-(\d{4}) Tijd: (\d{2}):(\d{2})/);
  if (!m) return null;
  const local = Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]);
  const there = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Chicago", dateStyle: "short", timeStyle: "medium" }).format(new Date(local));
  return local + (local - Date.parse(`${there.replace(" ", "T")}Z`));
}

// ---------------------------------------------------------------- documents

/**
 * A pair bought on GOAT. The engine books the runner's purchases on the StockX
 * contact, with GOAT's order number (digits only; StockX has "03-EP34ZQPHUJ")
 * on a line of its own under the product.
 */
export function isGoatPurchase(expense) {
  const line = expense?.invoice_lines?.[0];
  if (!/^Purchase Order \S+$/.test(text(line?.description))) return false;
  const contact = text(expense.cached_contact?.name);
  if (/^GOAT\b/i.test(contact)) return true;
  return /^StockX\b/i.test(contact) && /^\s*\d{6,10}\s*$/m.test(text(line.extended_description));
}

/**
 * An expense's total as Rompslomp shows it: per VAT rate, the lines excl. VAT
 * x (1 + rate), rounded once. Summing each line's own VAT is a few cents off
 * on long expenses (Woovin fees, checked 01-12-2026).
 */
export function expenseTotal(expense) {
  const byRate = new Map();
  for (const l of expense?.invoice_lines || []) {
    const rate = Number(l.vat_rate || 0);
    byRate.set(rate, (byRate.get(rate) || 0) + Number(l.price_without_vat || 0) * Number(l.quantity || 1));
  }
  return round2([...byRate].reduce((s, [rate, ex]) => s + round2(ex * (1 + rate)), 0));
}

/**
 * Indexes over the documents.
 *   invoices          sales invoices and credits (selection=all, recent)
 *   unpaidExpenseIds  ids from expenses?selection=unpaid: the API has no open
 *                     amount on an expense, this is the only sign it is open.
 *                     Credit expenses never appear there, so a credit's own
 *                     openness is checked on the web pick list instead.
 */
export function indexDocuments({ invoices = [], expenses = [], unpaidExpenseIds = new Set() }) {
  const byNumber = new Map();
  const byOrder = new Map();
  for (const inv of invoices) {
    const number = text(inv.invoice_number);
    if (number) byNumber.set(number, inv);
    const order = text(inv.description).match(/^(?:ORD|POFF|EXTD|MWTB|EORD)-\d+$/)?.[0];
    if (order) {
      if (!byOrder.has(order)) byOrder.set(order, []);
      byOrder.get(order).push(inv);
    }
  }

  const byLine = new Map();
  for (const exp of expenses) {
    const seen = new Set();
    for (const line of exp.invoice_lines || []) {
      const key = text(line.description).replace(/\s+·\s+.*$/, "").replace(/\s+�\s+.*$/, "");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (!byLine.has(key)) byLine.set(key, []);
      byLine.get(key).push(exp);
    }
  }

  return { byNumber, byOrder, byLine, unpaidExpenseIds, goat: expenses.filter(isGoatPurchase) };
}

const openAmount = (inv) => round2(Number(inv.open_amount || 0));

function invoiceTarget(inv) {
  return {
    kind: "invoice",
    id: inv.id,
    number: text(inv.invoice_number),
    contact: text(inv.cached_contact?.name),
    open: openAmount(inv),
    date: text(inv.date)
  };
}

function expenseTarget(exp, label) {
  return {
    kind: "expense",
    id: exp.id,
    number: label,
    contact: text(exp.cached_contact?.name),
    total: expenseTotal(exp),
    date: text(exp.date)
  };
}

// ----------------------------------------------------------------- bank text

/** "Naam: X Omschrijving: Y IBAN: …" as ING writes it into Rompslomp. */
export function parseBankLine(description) {
  const d = text(description);
  const stop = "(?=IBAN:|Kenmerk:|Reden:|Datum/Tijd:|Valutadatum:|Machtiging ID:|Incassant ID:|$)";
  const name = d.match(/^Naam:\s*(.*?)\s*Omschrijving:/)?.[1] || "";
  const about = d.match(new RegExp(`Omschrijving:\\s*(.*?)\\s*${stop}`))?.[1] || "";
  const kenmerk = d.match(new RegExp(`Kenmerk:\\s*(.*?)\\s*${stop}`))?.[1] || "";
  const returned = /Reden:/.test(d);
  const iban = d.match(/IBAN:\s*([A-Z]{2}\d{2}[A-Z0-9]+?)\s*(?=Kenmerk:|Reden:|Datum\/Tijd:|Valutadatum:|Machtiging ID:|Incassant ID:|$)/)?.[1] || "";
  return { name, about, kenmerk, iban, returned, structured: /^Naam:/.test(d) };
}

/**
 * The Nordic Sneakers payout a bank line pays, or "" when it is not theirs:
 * "Naam: Hendil ApSOmschrijving: Nordicsneakers payout958f091fIBAN: …"
 */
export function nordicPayoutOfBankLine(description) {
  const bank = parseBankLine(description);
  if (!/hendil/i.test(bank.name)) return "";
  return `${bank.about} ${bank.kenmerk}`.match(/payout\s*#?([0-9a-f]{8})(?![0-9a-f])/i)?.[1]?.toLowerCase() || "";
}

/** Invoice numbers in free text: "KC202610-2280", "KC202610 2280", "KC2026102280". */
export function invoiceNumbersIn(value) {
  const found = new Set();
  for (const m of text(value).matchAll(/KC\s?(20\d{4})\s?[-–]?\s?(\d{3,5})(?!\d)/gi)) found.add(`KC${m[1]}-${m[2]}`);
  return [...found];
}

export function orderIdsIn(value) {
  return [...new Set([...text(value).matchAll(/\b(ORD|POFF|EXTD|MWTB|EORD)[-\s]?(\d{4,7})\b/gi)].map((m) => `${m[1].toUpperCase()}-${m[2]}`))];
}

/**
 * A Payment Export batch (admin/sepaExport.js) as ING books it: one
 * "Verzamelbetaling" line, "Batch ID: KCP-20261202093824", for every transfer
 * in the file (02-12-2026). The units carry it as their Payment Note.
 */
export function batchIdIn(value) {
  return text(value).match(/\bKCP-\d{14}(?!\d)/)?.[0] || "";
}

/** Payment Note codes, "MON20260211" / "AKA20260808-2". */
export function paymentCodesIn(value) {
  return [...new Set([...text(value).matchAll(/\b([A-Z]{2,5}20\d{6}(?:-\d+)?)\b/g)].map((m) => m[1]))];
}

/** SneakerAsk pays with "PO-20261028-040-.176299": the Shopify order number. */
export function sneakerAskOrderNumber(about) {
  return text(about).match(/^PO-\d{8}-\d+-\.(\d{4,7})\b/)?.[1] || "";
}

// --------------------------------------------------------------- name check

const GENERIC = new Set([
  "bv", "b", "v", "nv", "gmbh", "ohg", "kg", "ug", "sl", "sa", "sarl", "srl", "spa", "ltd", "limited", "llc", "inc",
  "bt", "kft", "sp", "z", "oo", "spolka", "ograniczona", "odpowiedzialnoscia", "via", "and", "the", "van", "de", "der",
  "het", "en", "et", "cie", "store", "shop", "sneakers", "sneaker", "kicks", "trading", "handel", "handelsvertrieb",
  "distributor", "distribution", "company", "group", "rabo", "zakelijk", "betaalverzoek", "tikkie", "resell", "studio"
]);

function nameTokens(value) {
  return text(value)
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((t) => t.length >= 3 && !GENERIC.has(t));
}

/** True when the two names share a distinctive word ("Dominicks Distributor Bt" ↔ "Dominicks Distributor Keresekedelmi"). */
/** Stricter: every distinctive word of the contact is on the bank line (not just "Lorenzo"). */
export function namesMatchAll(bankName, contactName) {
  const a = new Set(nameTokens(bankName));
  const b = nameTokens(contactName);
  if (!a.size || !b.length) return false;
  if (b.every((t) => a.has(t))) return true;
  const squash = (v) => nameTokens(v).join("");
  const sa = squash(bankName), sb = squash(contactName);
  return sb.length >= 6 && sa.includes(sb);
}

export function namesMatch(bankName, contactName) {
  // The very same name, even when all its words are generic ("JM-Resell").
  const plain = (v) => text(v).normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (plain(bankName).length >= 5 && plain(bankName) === plain(contactName)) return true;
  const a = new Set(nameTokens(bankName));
  const b = nameTokens(contactName);
  if (!a.size || !b.length) return false;
  if (b.some((t) => a.has(t))) return true;
  // "KicksbyMattie" vs "Kicks by Mattie": compare squashed.
  const squash = (v) => nameTokens(v).join("");
  const sa = squash(bankName), sb = squash(contactName);
  return sa.length >= 6 && sb.length >= 6 && (sa.includes(sb) || sb.includes(sa));
}

// --------------------------------------------------------------------- plan

/**
 * payments   unbooked payments (payments?selection=unbooked)
 * allPayments every payment of the period (to add up Woovin payouts)
 * docs       indexDocuments(...)
 * lookups    { shopifyOrder: Map("176299" → { orderId, invoiceNumber, store }),
 *              paymentCode:  Map("MON20260211" → [{ orderId, seller }]),
 *              goatOrders:   [{ orderId, at (ms), price }] bought by the runner }
 * Returns { link: [...], review: [...], skipped: {reason: count},
 *           refunds: [{ orderId, amount, paid_at, code }] GOAT paid back, not cancelled here yet }.
 */
export function planLinks({ payments = [], allPayments = [], docs, lookups = {} }) {
  const link = [];
  const review = [];
  const skipped = {};
  const skip = (reason) => { skipped[reason] = (skipped[reason] || 0) + 1; };

  const base = (p) => ({
    payment_id: p.id,
    paid_at: text(p.paid_at).slice(0, 10),
    amount: round2(p.amount),
    account: text(p.account_path).includes("kruisposten") ? "Kruisposten" : text(p.account_path) === ING_PATH ? "ING" : text(p.account_path) === MOLLIE_PATH ? "Mollie" : text(p.account_path),
    description: text(p.description)
  });
  const toReview = (p, reason, extra = {}) => review.push({ ...base(p), reason, ...extra });
  const toLink = (p, rule, target, extra = {}) => link.push({ ...base(p), rule, target, ...extra });

  // A sales document paid by +amount (invoice) or −amount (credit), open for exactly that.
  const checkInvoice = (p, number) => {
    const inv = docs.byNumber.get(number);
    if (!inv) return { error: `${number} not found in Rompslomp` };
    const t = invoiceTarget(inv);
    if (cents(t.open) === 0) return { error: `${number} is already paid` };
    if (cents(t.open) !== cents(p.amount)) return { error: `${number} is open for € ${t.open.toFixed(2)}, the payment is € ${round2(p.amount).toFixed(2)}` };
    return { target: t };
  };

  // One expense with this line text, of this total (sign: an expense is paid by a minus).
  // paid: a bulk payment's own purchase may already be paid by it (a run
  // stopped half-way); the web then checks that this payment booked it.
  const checkExpense = (p, label, { credit = false, paid = false } = {}) => {
    const found = docs.byLine.get(label) || [];
    if (!found.length) return { error: `no expense "${label}"` };
    const fit = found.filter((e) => cents(expenseTotal(e)) === cents(-Number(p.amount)));
    if (!fit.length) return { error: `"${label}" is € ${found.map((e) => expenseTotal(e).toFixed(2)).join(" / ")}, the payment is € ${round2(p.amount).toFixed(2)}` };
    // Only open ones; a credit expense is never in selection=unpaid, the web pick list decides.
    const open = credit ? fit : fit.filter((e) => docs.unpaidExpenseIds.has(e.id));
    if (!open.length && paid && fit.length === 1) return { target: { ...expenseTarget(fit[0], label), paid: true } };
    if (!open.length) return { error: `"${label}" is already paid` };
    if (open.length > 1) return { error: `${open.length} open expenses "${label}" of this amount` };
    return { target: expenseTarget(open[0], label) };
  };

  // The open expenses with this line text for these prices, one per price:
  // all of them open, and no open one left over (that would be a guess).
  const checkExpenses = (label, prices, { paid = false } = {}) => {
    if (prices.length === 1) {
      const r = checkExpense({ amount: -prices[0] }, label, { paid });
      return r.target ? { targets: [r.target] } : r;
    }
    const found = docs.byLine.get(label) || [];
    if (!found.length) return { error: `no expense "${label}"` };
    const open = found.filter((e) => docs.unpaidExpenseIds.has(e.id));
    const want = prices.map((x) => cents(x)).sort((a, b) => a - b).join(",");
    const have = open.map((e) => cents(expenseTotal(e))).sort((a, b) => a - b).join(",");
    if (want !== have) return { error: `${prices.length} units on ${label.replace("Purchase Order ", "")} (€ ${prices.map((x) => round2(x).toFixed(2)).join(" / ")}), its open expenses are € ${open.map((e) => expenseTotal(e).toFixed(2)).join(" / ") || "none"}` };
    return { targets: open.map((e) => expenseTarget(e, label)) };
  };

  // Every document claimed by one payment only; a second claim sends both to review.
  const claims = new Map();

  const woovinBank = [];
  const nordicBank = [];
  // Nothing of ours to find on the line. ING is full of those (cards, PayPal,
  // GOAT) and only counts them; the Mollie account has few, so each of them
  // is on the list and nothing on that account stays open unseen (15-12-2026).
  const leave = (p, reason) => {
    if (text(p.account_path) === MOLLIE_PATH) toReview(p, "No order, invoice or Payment Note code of ours on this line: book it by hand");
    else skip(reason);
  };

  const mollieBank = [];

  /*
   * A refund carries the code of its charge, so the charge is certain; its
   * purchase is found the way the charge finds it, paid or not. The refund
   * goes to that purchase's credit. No credit yet: the order was never
   * cancelled with us, and `refunds` hands it to the after-order service.
   */
  const refunds = [];
  function goatRefund(p, code) {
    const day = dayOf(p.paid_at);
    const back = round2(p.amount);
    const charges = allPayments.filter((x) => Number(x.amount) < 0 && text(x.account_path) === text(p.account_path)
      && goatCardCode(x.description) === code && dayOf(x.paid_at) <= day && dayOf(x.paid_at) >= day - GOAT_REFUND_DAYS * DAY_MS);
    if (charges.length !== 1) { toReview(p, `GOAT refund ${code}: ${charges.length} payments with this code`); return; }
    const paid = round2(-Number(charges[0].amount));
    const paidOn = text(charges[0].paid_at).slice(0, 10);
    const name = (e) => text(e.invoice_lines[0].description).replace("Purchase Order ", "");

    const at = cardTime(charges[0].description);
    const minutes = (o) => (at - o.at) / 60_000;
    const runner = at == null ? [] : (lookups.goatOrders || []).filter((o) => minutes(o) >= -1 && minutes(o) <= GOAT_MINUTES && Math.abs(paid - o.price) <= o.price * GOAT_DIFFERENCE);
    const bought = [...new Set(runner.length === 1 ? [runner[0].orderId] : docs.goat.filter((e) => cents(expenseTotal(e)) === cents(paid)
      && dayOf(e.date) >= dayOf(paidOn) - GOAT_DAYS_BEFORE * DAY_MS && dayOf(e.date) <= dayOf(paidOn) + GOAT_DAYS_AFTER * DAY_MS).map(name))];

    if (cents(back) !== cents(paid)) { toReview(p, `GOAT gave € ${back.toFixed(2)} back of the € ${paid.toFixed(2)} paid on ${paidOn}${bought.length === 1 ? ` for ${bought[0]}` : ""}: book it by hand`); return; }
    if (!bought.length) { toReview(p, `GOAT refund of the payment of ${paidOn}, which has no purchase in Rompslomp: book the two against each other`); return; }
    if (bought.length > 1) { toReview(p, `GOAT refund of the payment of ${paidOn}: ${bought.length} purchases of this amount (${bought.join(", ")})`); return; }

    const order = bought[0];
    const credits = docs.byLine.get(`Credit Purchase Order ${order}`) || [];
    const fit = credits.filter((e) => cents(expenseTotal(e)) === cents(-back));
    if (fit.length === 1) { toLink(p, "goat_refund", expenseTarget(fit[0], `Credit Purchase Order ${order}`), { reference: `${code} → ${order}` }); return; }
    if (credits.length) { toReview(p, `GOAT refund of ${order}: ${fit.length} credits of this amount`); return; }
    // Bought again since: this refund is of the first pair, not of the one on its way.
    const again = (docs.byLine.get(`Purchase Order ${order}`) || []).length > 1;
    toReview(p, `GOAT refunded ${order} in full, but its purchase is not credited yet${again ? " (and it was bought more than once)" : ": it is linked once the order is cancelled"}`);
    if (!again) refunds.push({ orderId: order, amount: back, paid_at: text(p.paid_at).slice(0, 10), code });
  }

  // Customers with open invoices, read once when first needed.
  let contacts = null;
  const openContacts = () => {
    if (contacts) return contacts;
    const by = new Map();
    for (const inv of docs.byNumber.values()) {
      const open = openAmount(inv);
      if (open <= 0.005) continue;
      const name = text(inv.cached_contact?.name);
      // "APLUG.PL" and "APLUG.PL Sp. z o.o." are one customer.
      const key = nameTokens(name).join(" ");
      if (!key) continue;
      const c = by.get(key) || { name, count: 0, open: 0 };
      c.count += 1;
      c.open = round2(c.open + open);
      by.set(key, c);
    }
    contacts = [...by.values()];
    return contacts;
  };

  // Orders in a return swap: "Kruispost ORD-new/ORD-old: …".
  const swaps = new Set();
  for (const x of [...allPayments, ...payments]) {
    const m = text(x.description).match(/^Kruispost ((?:ORD|POFF|EXTD|MWTB|EORD)-\d+)\/((?:ORD|POFF|EXTD|MWTB|EORD)-\d+):/);
    if (m) { swaps.add(m[1]); swaps.add(m[2]); }
  }

  for (const p of payments) {
    const d = text(p.description);
    const path = text(p.account_path);

    // ---- 1. Kruisposten, made by our flows
    if (path === KRUISPOSTEN_PATH) {
      let m;
      if ((m = d.match(/^Kruispost [^:]+: (KC\d{6}-\d+) \(factuur /))) {
        const r = checkInvoice(p, m[1]);
        r.target ? toLink(p, "kruispost_sales", r.target) : toReview(p, r.error);
      } else if ((m = d.match(/^Kruispost [^:]+: ((?:Credit )?Purchase Order \S+) \(inkoop /))) {
        const r = checkExpense(p, m[1], { credit: m[1].startsWith("Credit ") });
        r.target ? toLink(p, "kruispost_purchase", r.target) : toReview(p, r.error);
      } else if ((m = d.match(/^Woovin payout #(\d+): (KC\d{6}-\d+) \(/))) {
        const r = checkInvoice(p, m[2]);
        r.target ? toLink(p, "woovin_document", r.target) : toReview(p, r.error);
      } else if ((m = d.match(/^Woovin payout #(\d+): kosten payout invoice #(\d+)$/))) {
        // Fee expense lines read "Woovin payout invoice #N · ORD-x · fee".
        const r = checkExpense(p, `Woovin payout invoice #${m[2]}`);
        r.target ? toLink(p, "woovin_fees", r.target) : toReview(p, r.error);
      } else if ((m = d.match(/^Nordic payout #([0-9a-f]{8}): (KC\d{6}-\d+) \(/))) {
        const r = checkInvoice(p, m[2]);
        r.target ? toLink(p, "nordic_document", r.target) : toReview(p, r.error);
      } else if ((m = d.match(/^Nordic payout #([0-9a-f]{8}): kosten payout invoice #([0-9a-f]{8})$/))) {
        // Fee expense lines read "Nordic payout invoice #id · ORD-x · late shipment".
        const r = checkExpense(p, `Nordic payout invoice #${m[2]}`);
        r.target ? toLink(p, "nordic_fees", r.target) : toReview(p, r.error);
      } else if ((m = d.match(/^Mollie payout ([\d.]+): (KC\d{6}-\d+) \(/))) {
        const r = checkInvoice(p, m[2]);
        r.target ? toLink(p, "mollie_document", r.target) : toReview(p, r.error);
      } else if ((m = d.match(/^Mollie payout ([\d.]+): (kosten|aflossing Mollie Capital|rente Mollie Capital)$/))) {
        const name = MOLLIE_ACCOUNTS[m[2]];
        toLink(p, "mollie_account", { kind: "account", id: name, number: name, label: name, contact: "Mollie", total: round2(p.amount) }, { reference: `Mollie payout ${m[1]} ${m[2]}` });
      } else {
        toReview(p, "Kruisposten payment not made by our flows");
      }
      continue;
    }

    if (!BANK_PATHS.includes(path)) { skip("not ING, Mollie or Kruisposten"); continue; }

    const bank = parseBankLine(d);
    const amount = Number(p.amount);

    // ---- 4. Between our own accounts (Mollie ↔ ING): both lines to
    // Kruisposten, where they cancel out. Only with the other side there, the
    // same amount the other way within a week.
    const other = Object.entries(OWN_IBANS).find(([at, iban]) => at !== path && iban === bank.iban.toUpperCase());
    if (other) {
      const day = Date.parse(text(p.paid_at).slice(0, 10));
      const twin = allPayments.find((x) => text(x.account_path) === other[0] && cents(x.amount) === -cents(amount)
        && Math.abs(Date.parse(text(x.paid_at).slice(0, 10)) - day) <= 7 * 86_400_000);
      if (!twin) { toReview(p, `transfer between our own accounts: no line of € ${round2(-amount).toFixed(2)} on the other account within a week`); continue; }
      const to = other[0] === ING_PATH ? "ING" : "Mollie";
      toLink(p, "own_transfer", { kind: "account", id: "kruisposten", number: "Kruisposten", contact: "", total: round2(amount) },
        { reference: `Overboeking eigen rekening ${amount < 0 ? "naar" : "van"} ${to}` });
      continue;
    }
    const all = `${bank.about} ${bank.kenmerk}`;

    // ---- 3. Woovin payouts
    const woovin = /WOOVIN B\.V\./i.test(bank.name) && all.match(/Payout (\d+)/i);
    if (woovin) { woovinBank.push({ p, number: woovin[1] }); continue; }
    const nordic = nordicPayoutOfBankLine(d);
    if (nordic) { nordicBank.push({ p, number: nordic }); continue; }

    // ---- 5. Mollie payouts and the Mollie Capital loan
    const payout = /Mollie/i.test(bank.name) && d.match(/REF\s*T?(\d{6,}\.\d{4}\.\d{2})/);
    if (payout) { mollieBank.push({ p, reference: payout[1] }); continue; }
    if (/Funding for MollieCapital/i.test(d)) {
      if (amount <= 0) { toReview(p, "Mollie Capital line going out"); continue; }
      toLink(p, "mollie_capital_loan", { kind: "account", id: "Lening Mollie Capital", number: "Lening Mollie Capital", label: "Lening Mollie Capital", contact: bank.name, total: round2(amount) }, { reference: "Lening Mollie Capital" });
      continue;
    }
    if (/Mollie/i.test(bank.name) || /Mollie/i.test(d)) { leave(p, "Mollie (out of scope)"); continue; }

    // ---- 7. GOAT gives money back, under the code it was charged with
    const refundCode = amount > 0 ? goatCardCode(d) : "";
    if (refundCode) { goatRefund(p, refundCode); continue; }

    // ---- 2. Bank lines with a reference
    if (amount > 0) {
      const sa = /sneakerask/i.test(bank.name) && sneakerAskOrderNumber(bank.about);
      if (sa) {
        const order = lookups.shopifyOrder?.get(sa);
        if (!order) { toReview(p, `SneakerAsk order .${sa} not found in Airtable`); continue; }
        if (!order.invoiceNumber) { toReview(p, `${order.orderId} (SneakerAsk .${sa}) has no Rompslomp invoice`); continue; }
        const r = checkInvoice(p, order.invoiceNumber);
        if (!r.target) { toReview(p, `${order.orderId}: ${r.error}`); continue; }
        if (!namesMatch(bank.name, r.target.contact)) { toReview(p, `name "${bank.name}" ≠ "${r.target.contact}"`, { target: r.target }); continue; }
        toLink(p, "sneakerask", r.target, { reference: `.${sa} → ${order.orderId}` });
        continue;
      }

      const numbers = invoiceNumbersIn(all);
      // "Factuur KC2026 2218": the month left out. The number runs on across
      // months, so one 2026 invoice ends in -2218 at most.
      if (!numbers.length) {
        const m = all.match(/KC\s?(20\d{2})\s+(\d{3,5})(?!\d)/i);
        const hits = m ? [...docs.byNumber.keys()].filter((n) => n.startsWith(`KC${m[1]}`) && n.endsWith(`-${m[2]}`)) : [];
        if (hits.length === 1) numbers.push(hits[0]);
      }
      const orders = numbers.length ? [] : orderIdsIn(all);
      if (!numbers.length && !orders.length) {
        // No invoice number, but from a customer with open invoices (APLUG's
        // "PRE-PAYMENT OCTOBERINVOICE"): which invoices it pays is Dario's call.
        const from = openContacts().filter((c) => namesMatchAll(bank.name, c.name));
        if (from.length === 1) {
          const c = from[0];
          toReview(p, `No invoice number. ${c.name} has ${c.count} open invoice${c.count === 1 ? "" : "s"} (€ ${c.open.toFixed(2)}): link this payment to the ones it pays by hand.`);
        } else leave(p, "incoming without a reference");
        continue;
      }
      if (bank.returned) { toReview(p, "returned payment (Reden:)"); continue; }
      if (numbers.length > 1 || orders.length > 1) {
        const docsOf = numbers.map((n) => docs.byNumber.get(n)).filter(Boolean);
        const sum = round2(docsOf.reduce((s, i) => s + openAmount(i), 0));
        toReview(p, `${numbers.length || orders.length} documents in one payment (${(numbers.length ? numbers : orders).join(", ")})${numbers.length && cents(sum) === cents(amount) ? "; their open amounts add up" : ""}`);
        continue;
      }

      let r;
      if (numbers.length) r = checkInvoice(p, numbers[0]);
      else {
        const open = (docs.byOrder.get(orders[0]) || []).filter((i) => cents(openAmount(i)) > 0);
        r = open.length === 1 ? checkInvoice(p, text(open[0].invoice_number))
          : { error: open.length ? `${open.length} open invoices for ${orders[0]}` : `no open invoice for ${orders[0]}` };
      }
      if (!r.target) { toReview(p, r.error); continue; }
      if (!namesMatch(bank.name, r.target.contact)) { toReview(p, `name "${bank.name}" ≠ "${r.target.contact}"`, { target: r.target }); continue; }
      toLink(p, "bank_invoice", r.target, { reference: numbers[0] || orders[0] });
      continue;
    }

    // ---- 6. GOAT card payments
    const goatCode = goatCardCode(d);
    if (goatCode) {
      const day = dayOf(p.paid_at);
      const at = cardTime(d);
      const minutes = (o) => (at - o.at) / 60_000;
      const bought = at == null ? [] : (lookups.goatOrders || []).filter((o) => minutes(o) >= -1 && minutes(o) <= GOAT_MINUTES
        && Math.abs(-amount - o.price) <= o.price * GOAT_DIFFERENCE);
      if (bought.length > 1) { toReview(p, `${bought.length} GOAT purchases at this time and amount: ${bought.map((o) => o.orderId).join(", ")}`); continue; }
      if (bought.length) {
        const name = `Purchase Order ${bought[0].orderId}`;
        const own = docs.goat.filter((e) => docs.unpaidExpenseIds.has(e.id) && text(e.invoice_lines[0].description) === name
          && Math.abs(expenseTotal(e) + amount) <= expenseTotal(e) * GOAT_DIFFERENCE);
        if (own.length !== 1) { toReview(p, `GOAT purchase ${bought[0].orderId}: ${own.length} open purchases of about this amount in Rompslomp`); continue; }
        const target = expenseTarget(own[0], name);
        const differs = cents(target.total) !== cents(-amount);
        if (differs && own[0].invoice_lines.length !== 1) { toReview(p, `"${name}" has ${own[0].invoice_lines.length} lines and is not the amount paid`); continue; }
        toLink(p, "goat_card", target, { reference: goatCode, ...(differs ? { adjust: { from: target.total, to: round2(-amount) } } : {}) });
        continue;
      }
      // By amount: not a runner purchase that was paid at another time.
      const elsewhere = new Set(at == null ? [] : (lookups.goatOrders || []).map((o) => `Purchase Order ${o.orderId}`));
      const fit = docs.goat.filter((e) => docs.unpaidExpenseIds.has(e.id) && cents(expenseTotal(e)) === cents(-amount)
        && !elsewhere.has(text(e.invoice_lines[0].description))
        && dayOf(e.date) >= day - GOAT_DAYS_BEFORE * DAY_MS && dayOf(e.date) <= day + GOAT_DAYS_AFTER * DAY_MS);
      const label = (e) => text(e.invoice_lines[0].description);
      if (fit.length === 1) toLink(p, "goat_card", expenseTarget(fit[0], label(fit[0])), { reference: goatCode });
      else if (fit.length) toReview(p, `${fit.length} open GOAT purchases of this amount: ${fit.map((e) => label(e).replace("Purchase Order ", "")).join(", ")}`);
      else if (path === MOLLIE_PATH) toReview(p, "GOAT card payment, but no open GOAT purchase of exactly this amount around this date");
      else skip("GOAT card payment without an open purchase of this amount");
      continue;
    }

    // Outgoing. An ING batch line is not "Naam: …Omschrijving: …", so its
    // batch id is read from the whole text; it stands for every unit in it.
    const batchId = amount < 0 ? batchIdIn(d) : "";
    const codes = batchId ? [batchId] : paymentCodesIn(all);
    const orders = batchId ? [] : orderIdsIn(all);
    if (!codes.length && !orders.length) { leave(p, "outgoing without a reference"); continue; }
    if (bank.returned) { toReview(p, "returned payment (Reden:)"); continue; }

    if (orders.length === 1 && !codes.length) {
      const r = checkExpense(p, `Purchase Order ${orders[0]}`);
      if (!r.target) { toReview(p, r.error); continue; }
      if (!namesMatch(bank.name, r.target.contact)) { toReview(p, `name "${bank.name}" ≠ "${r.target.contact}"`, { target: r.target }); continue; }
      toLink(p, "bank_expense", r.target, { reference: orders[0] });
      continue;
    }

    if (codes.length === 1) {
      const code = codes[0];
      const units = lookups.paymentCode?.get(code) || [];
      if (!units.length) { toReview(p, `Payment Note ${code}: no units found`); continue; }
      const sum = round2(units.reduce((s, u) => s + Number(u.price || 0), 0));
      // Paid a little less than the units (Dario, 01-12-2026): linked anyway,
      // the difference left open and put on Dario's list.
      const short = round2(sum + amount);
      // A batch is ours, made from these very units: to the cent.
      if (short < 0 || short > (batchId ? 0 : BULK_DIFFERENCE_MAX)) { toReview(p, `Payment Note ${code}: ${units.length} units add up to € ${sum.toFixed(2)}, the payment is € ${round2(-amount).toFixed(2)}`); continue; }
      const noOrder = units.filter((u) => !u.orderId);
      if (noOrder.length) { toReview(p, `Payment Note ${code}: no order for ${noOrder.slice(0, 5).map((u) => u.unit).join(", ")}`); continue; }
      const ids = [...new Set(units.map((u) => u.orderId))];
      // A Payment Note moved to another pair after a return comes with a swap on
      // Kruisposten ("Kruispost ORD-new/ORD-old"); the bank would then pay the
      // new pair twice, so such a payment is Dario's.
      const swapped = ids.filter((id) => swaps.has(id));
      if (swapped.length) { toReview(p, `Payment Note ${code}: ${swapped.join(", ")} took part in a return swap`); continue; }

      // Every unit's own purchase, open, for the unit's price. Several units on
      // one deal (partner stock on an External Sale: "Purchase Order EXTD-x"
      // once per pair) need exactly as many open expenses, with the same prices.
      const items = [];
      let error = "";
      for (const id of ids) {
        const r = checkExpenses(`Purchase Order ${id}`, units.filter((u) => u.orderId === id).map((u) => u.price), { paid: units.length > 1 });
        if (!r.targets) { error = r.error; break; }
        items.push(...r.targets);
      }
      if (error) { toReview(p, `Payment Note ${code}: ${error}`); continue; }
      if (items.length && items.every((t) => t.paid)) { toReview(p, `Payment Note ${code}: every purchase is already paid`); continue; }
      // Already paid ones first: the web books on from there.
      items.sort((a, b) => Number(Boolean(b.paid)) - Number(Boolean(a.paid)));
      const contacts = [...new Set(items.map((t) => t.contact))];
      // A batch pays many sellers at once; the batch id and the sum stand in for the names.
      if (contacts.length !== 1 && !batchId) { toReview(p, `Payment Note ${code}: purchases from ${contacts.length} contacts (${contacts.slice(0, 3).join(", ")})`); continue; }

      if (items.length === 1 && !short) {
        if (!batchId && !namesMatch(bank.name, items[0].contact)) { toReview(p, `name "${bank.name}" ≠ "${items[0].contact}"`, { target: items[0] }); continue; }
        toLink(p, "bank_payment_note", items[0], { reference: `${code} → ${ids[0]}` });
      } else {
        // Paid to whoever the seller names (Jimmy, Shanghai: changing names),
        // so the code, one seller and the sum to the cent stand in for the name.
        toLink(p, "bank_payment_note_bulk", { kind: "expenses", id: `bulk:${code}`, number: `${items.length} purchases (${code})`, contact: batchId && contacts.length > 1 ? `${contacts.length} sellers` : contacts[0], total: sum, items, difference: short, code },
          { reference: `${code} → ${ids.length} units${short ? `, € ${short.toFixed(2)} short` : ""}` });
      }
      continue;
    }

    toReview(p, `${orders.length + codes.length} references in one payment (${[...orders, ...codes].join(", ")})`);
  }

  // ---- Woovin bank lines: the payout's Kruisposten payments have to add up.
  for (const { p, number } of woovinBank) {
    const tag = `Woovin payout #${number}:`;
    const ours = allPayments.filter((x) => text(x.account_path) === KRUISPOSTEN_PATH && text(x.description).startsWith(tag));
    const sum = round2(ours.reduce((s, x) => s + Number(x.amount), 0));
    if (!ours.length) { toReview(p, `Woovin payout #${number} is not booked yet (upload its PDF in Finance › Marketplace Payouts)`); continue; }
    if (cents(sum) !== cents(p.amount)) { toReview(p, `Woovin payout #${number}: Kruisposten payments add up to € ${sum.toFixed(2)}, the bank line is € ${round2(p.amount).toFixed(2)}`); continue; }
    toLink(p, "woovin_bank", { kind: "account", id: "kruisposten", number: "Kruisposten", contact: "WOOVIN B.V.", total: sum }, { reference: `Woovin payout #${number} (${ours.length} payments)` });
  }

  // ---- Nordic Sneakers bank lines: the same.
  for (const { p, number } of nordicBank) {
    const tag = `Nordic payout #${number}:`;
    const ours = allPayments.filter((x) => text(x.account_path) === KRUISPOSTEN_PATH && text(x.description).startsWith(tag));
    const sum = round2(ours.reduce((s, x) => s + Number(x.amount), 0));
    if (!ours.length) { toReview(p, `Nordic payout #${number} is not booked yet (book it in Finance › Marketplace Payouts)`); continue; }
    if (cents(sum) !== cents(p.amount)) { toReview(p, `Nordic payout #${number}: Kruisposten payments add up to € ${sum.toFixed(2)}, the bank line is € ${round2(p.amount).toFixed(2)}`); continue; }
    toLink(p, "nordic_bank", { kind: "account", id: "kruisposten", number: "Kruisposten", contact: "Hendil ApS", total: sum }, { reference: `Nordic payout #${number} (${ours.length} payments)` });
  }

  // ---- Mollie payout bank lines: the payout's Kruisposten payments have to add up.
  for (const { p, reference } of mollieBank) {
    const tag = `Mollie payout ${reference}:`;
    const lines = [...allPayments, ...payments].filter((x) => text(x.account_path) === KRUISPOSTEN_PATH && text(x.description).startsWith(tag));
    const ours = [...new Map(lines.map((x) => [x.id, x])).values()];
    const sum = round2(ours.reduce((s, x) => s + Number(x.amount), 0));
    // Not written: molliePayoutBooking.js put the reason on the list already, or the payout is from before it.
    if (!ours.length) { skip("Mollie payout not written"); continue; }
    if (cents(sum) !== cents(p.amount)) { toReview(p, `Mollie payout ${reference}: Kruisposten payments add up to € ${sum.toFixed(2)}, the bank line is € ${round2(p.amount).toFixed(2)}`); continue; }
    toLink(p, "mollie_bank", { kind: "account", id: "kruisposten", number: "Kruisposten", contact: "Mollie", total: sum }, { reference: `Mollie payout ${reference} (${ours.length} payments)` });
  }

  // ---- One payment per document.
  const keysOf = (row) => row.target.kind === "account" ? []
    : row.target.kind === "expenses" ? row.target.items.map((t) => `expense:${t.id}`)
    : [`${row.target.kind}:${row.target.id}`];
  for (const row of link) for (const key of keysOf(row)) claims.set(key, (claims.get(key) || 0) + 1);
  const certain = [];
  for (const row of link) {
    const twice = keysOf(row).filter((key) => claims.get(key) > 1);
    if (twice.length) review.push({ ...row, reason: `${claims.get(twice[0])} payments point to ${row.target.kind === "expenses" ? `one of ${row.target.number}` : row.target.number}` });
    else certain.push(row);
  }

  return { link: certain, review, skipped, refunds };
}
