// admin/mollieBusiness.js
//
// The Mollie Business Account (the IBAN at Mollie, opened 04-12-2026): seller
// payouts as draft transfers. A draft moves no money until someone approves it
// in the Mollie app; then it goes out as SEPA Instant. Fully automatic
// transfers (POST /v2/business-accounts/transfers) need Mollie's Outbound
// Payments approval, which we do not have.
//
// Auth: an advanced access token (access_...) made in Mollie > Developers >
// API keys with business-accounts.read, business-account-draft-transfers.read
// and business-account-draft-transfers.write, and a public key registered with
// it. Live requests are signed with that key (Ed25519, docs "request signing").
//
// Env: MOLLIE_BUSINESS_TOKEN, MOLLIE_SIGNING_KEY (the private key PEM; "\n"
// written out works too), MOLLIE_BUSINESS_IBAN (optional, else the first
// active account).

import crypto from "node:crypto";

const BASE = "https://api.mollie.com";
const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

export class MollieBusinessError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

export function mollieBusinessConfigured(env = process.env) {
  return Boolean(text(env.MOLLIE_BUSINESS_TOKEN));
}

/**
 * The private key, however it was pasted into the env: a PEM with real or
 * written-out newlines, one line with spaces, quotes around it, or only the
 * base64. Never throws: a key that cannot be read is an error on the first
 * Mollie call, not a server that will not start (04-12-2026).
 */
export function readSigningKey(value) {
  const raw = text(value).replace(/^["']|["']$/g, "").replace(/\\r|\\n/g, "\n");
  if (!raw) return { key: null, error: "" };
  const body = raw.replace(/-----(BEGIN|END)[A-Z ]*-----/g, "").replace(/\s+/g, "");
  try {
    return { key: crypto.createPrivateKey({ key: Buffer.from(body, "base64"), format: "der", type: "pkcs8" }), error: "" };
  } catch (err) {
    return { key: null, error: `MOLLIE_SIGNING_KEY cannot be read (${err.message}). Paste the whole private key PEM again.` };
  }
}

/** method \n path \n sorted query \n signed-at \n idempotency key \n sha256(body), signed with Ed25519. */
export function signaturePayload({ method, url, signedAt, idempotencyKey = "", body = "" }) {
  const u = new URL(url);
  const query = [...u.searchParams.entries()]
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  const hash = crypto.createHash("sha256").update(body, "utf8").digest("hex");
  return [method.toLowerCase(), u.pathname, query, signedAt, idempotencyKey, hash].join("\n");
}

export function createMollieBusiness({ env = process.env, fetchImpl = fetch, now = () => new Date() } = {}) {
  const token = text(env.MOLLIE_BUSINESS_TOKEN);
  const { key, error: keyError } = readSigningKey(env.MOLLIE_SIGNING_KEY);
  let account = null;

  async function call(method, path, { body, idempotencyKey } = {}) {
    if (!token) throw new MollieBusinessError("Mollie is not set up: MOLLIE_BUSINESS_TOKEN is missing on the server.", 503);
    if (keyError) throw new MollieBusinessError(keyError, 503);
    const url = `${BASE}${path}`;
    const raw = body === undefined ? "" : JSON.stringify(body);
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (raw) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    if (key) {
      const signedAt = now().toISOString(); // millisecond precision, as Mollie asks
      headers["X-Client-Signed-At"] = signedAt;
      headers["X-Client-Signature"] = crypto
        .sign(null, Buffer.from(signaturePayload({ method, url, signedAt, idempotencyKey, body: raw }), "utf8"), key)
        .toString("base64");
    }
    const res = await fetchImpl(url, { method, headers, body: raw || undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = text(data.detail || data.title) || `HTTP ${res.status}`;
      throw new MollieBusinessError(`Mollie: ${detail}${data.field ? ` (${data.field})` : ""}`, res.status === 422 || res.status === 400 ? 400 : 502);
    }
    return data;
  }

  /** The account we pay from: MOLLIE_BUSINESS_IBAN, or the first active one. */
  async function payingAccount() {
    if (account) return account;
    const wanted = text(env.MOLLIE_BUSINESS_IBAN).replace(/\s+/g, "").toUpperCase();
    if (wanted) return (account = { iban: wanted, name: "", id: "" });
    const data = await call("GET", "/v2/business-accounts/accounts");
    const list = data?._embedded?.businessAccounts || [];
    const found = list.find((a) => a.status === "active") || list[0];
    if (!found) throw new MollieBusinessError("Mollie: no business account found for this token.");
    return (account = {
      id: found.id,
      iban: text(found.accountDetails?.iban).replace(/\s+/g, ""),
      name: text(found.accountDetails?.accountHolderName || found.accountDetails?.name),
      balance: Number(found.balance?.total?.value)
    });
  }

  return {
    payingAccount,
    /**
     * The account as Mollie has it right now, with its balance: proves the
     * token and the signature work. Shown in the Payment Export dialog.
     */
    async accountStatus() {
      const wanted = text(env.MOLLIE_BUSINESS_IBAN).replace(/\s+/g, "").toUpperCase();
      const data = await call("GET", "/v2/business-accounts/accounts");
      const list = data?._embedded?.businessAccounts || [];
      const found = (wanted && list.find((a) => text(a.accountDetails?.iban).replace(/\s+/g, "").toUpperCase() === wanted)) ||
        list.find((a) => a.status === "active") || list[0];
      if (!found) throw new MollieBusinessError("Mollie: no business account found for this token.");
      const iban = text(found.accountDetails?.iban).replace(/\s+/g, "").toUpperCase();
      return {
        id: text(found.id),
        iban,
        name: text(found.accountDetails?.name || found.accountDetails?.accountHolderName),
        status: text(found.status),
        balance: Number(found.balance?.total?.value),
        ibanMatches: !wanted || wanted === iban
      };
    },
    /** One draft transfer, waiting for approval in the Mollie app. */
    async createDraftTransfer({ name, iban, amount, description, idempotencyKey }) {
      const from = await payingAccount();
      return call("POST", "/v2/business-accounts/draft-transfers", {
        idempotencyKey,
        body: {
          debtorIban: from.iban,
          creditor: { fullName: text(name).slice(0, 70), account: { iban } },
          amount: { currency: "EUR", value: (Math.round(Number(amount) * 100) / 100).toFixed(2) },
          description: text(description).slice(0, 140)
        }
      });
    },
    /**
     * Every booked transaction on the account, oldest first, from a day on
     * (YYYY-MM-DD, optional). Pages of 250 through the "from" cursor.
     */
    async listTransactions({ since = "" } = {}) {
      const status = await this.accountStatus();
      const id = status.id;
      const out = [];
      let from = "";
      for (let page = 0; page < 200; page++) {
        const q = new URLSearchParams({ limit: "250", sort: "asc" });
        if (since) q.set("processedAfter", `${since}T00:00:00Z`);
        if (from) q.set("from", from);
        const data = await call("GET", `/v2/business-accounts/accounts/${encodeURIComponent(id)}/transactions?${q}`);
        const rows = data?._embedded?.business_account_transactions || data?._embedded?.businessAccountTransactions || data?._embedded?.transactions || [];
        out.push(...rows);
        const next = data?._links?.next?.href;
        if (!next || !rows.length) break;
        from = new URL(next).searchParams.get("from") || "";
        if (!from) break;
      }
      return out;
    },
    async getDraftTransfer(id) {
      return call("GET", `/v2/business-accounts/draft-transfers/${encodeURIComponent(id)}`);
    }
  };
}
