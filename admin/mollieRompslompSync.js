// admin/mollieRompslompSync.js
//
// The Mollie Business Account has no bank feed into Rompslomp (Mollie's
// Bizcuit feed does not serve Rompslomp), so its transactions are written as
// payments on "Bank | Zakelijk | Mollie" through the API (04-12-2026).
//
// Each line is written the way ING's feed writes one,
//   "Naam: <name>Omschrijving: <text>IBAN: <iban>Kenmerk: <batr_ id>"
// so the Rompslomp linking reads it like an ING line (parseBankLine), and the
// Mollie transaction id in Kenmerk makes sure a line is written only once.

const text = (v) => (v == null ? "" : String(v)).trim();
const round2 = (n) => Math.round(Number(n) * 100) / 100;

export const MOLLIE_ACCOUNT_PATH = "activa.liquid_assets.bank_zakelijk_mollie_custom";
// The day the account was opened: nothing before it to sync.
export const MOLLIE_SYNC_FROM = "2026-12-01";

/** A Mollie transaction as the Rompslomp payment we write for it. */
export function paymentFor(tx) {
  const amount = round2(Number(tx.amount?.value || 0) * (tx.creditDebitIndicator === "debit" ? -1 : 1));
  const name = text(tx.counterparty?.name) || text(tx.type);
  const about = text(tx.description) || text(tx.type);
  const iban = text(tx.counterparty?.identifier);
  // Booking day in Amsterdam, as the bank shows it.
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date(tx.processedAt)).map((x) => [x.type, x.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    amount,
    description: `Naam: ${name}Omschrijving: ${about}${iban ? `IBAN: ${iban}` : ""}Kenmerk: ${tx.id}`,
    paidAt: day
  };
}

export const mollieIdIn = (description) => text(description).match(/\bbatr_[A-Za-z0-9]+/)?.[0] || "";

/**
 * Writes every booked Mollie transaction that is not on the Rompslomp
 * account yet. dry: only says what it would write.
 * deps: { mollie (createMollieBusiness), rompslomp (createRompslomp) }
 */
export async function syncMollieToRompslomp({ mollie, rompslomp, dry = false, since = MOLLIE_SYNC_FROM, log = () => {} }) {
  const accounts = await rompslomp.accounts("all");
  const account = accounts.find((a) => text(a.path) === MOLLIE_ACCOUNT_PATH);
  if (!account) throw new Error(`Rompslomp has no account ${MOLLIE_ACCOUNT_PATH} ("Bank | Zakelijk | Mollie").`);

  const transactions = (await mollie.listTransactions({ since })).filter((tx) => tx.processedAt);

  // What is on the account already: every payment, newest first, back to a
  // week before the oldest transaction (a line can be booked later than Mollie says).
  const oldest = transactions.map((tx) => tx.processedAt.slice(0, 10)).sort()[0] || since;
  const stop = new Date(Date.parse(oldest) - 7 * 86_400_000).toISOString().slice(0, 10);
  const have = new Set();
  for (let page = 1; page <= 400; page++) {
    const rows = (await rompslomp.read(`/payments?selection=all&page=${page}&per_page=100`))?.payments || [];
    for (const p of rows) if (Number(p.account_id) === Number(account.id)) have.add(mollieIdIn(p.description));
    const last = text(rows.at(-1)?.paid_at).slice(0, 10);
    if (rows.length < 100 || (last && last < stop)) break;
  }

  const missing = transactions.filter((tx) => !have.has(tx.id));
  const written = [];
  const failed = [];
  for (const tx of missing) {
    const p = paymentFor(tx);
    if (dry) { written.push({ id: tx.id, ...p }); continue; }
    try {
      const made = await rompslomp.createPayment({ amount: p.amount, description: p.description, accountId: account.id, paidAt: p.paidAt });
      written.push({ id: tx.id, payment_id: made?.id || null, ...p });
    } catch (err) {
      failed.push({ id: tx.id, ...p, error: err.message });
    }
  }
  log(`mollie → rompslomp: ${transactions.length} transactions, ${transactions.length - missing.length} already there, ${dry ? "would write" : "wrote"} ${written.length}${failed.length ? `, ${failed.length} failed` : ""}`);
  return { transactions: transactions.length, present: transactions.length - missing.length, written, failed, dry };
}
