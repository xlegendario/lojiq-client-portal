import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { createMollieBusiness, signaturePayload } from "../admin/mollieBusiness.js";
import { payPayoutsViaMollie } from "../admin/adminPayouts.js";

test("signaturePayload: method, path, sorted query, time, key and body hash on their own lines", () => {
  const p = signaturePayload({ method: "GET", url: "https://api.mollie.com/v2/x?b=2&a=1", signedAt: "2026-12-04T10:00:00.123Z" });
  assert.equal(p, "get\n/v2/x\na=1&b=2\n2026-12-04T10:00:00.123Z\n\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("createDraftTransfer signs the exact body it sends, from the account in the env", async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const calls = [];
  const mollie = createMollieBusiness({
    env: { MOLLIE_BUSINESS_TOKEN: "access_test", MOLLIE_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).replace(/\n/g, "\\n"), MOLLIE_BUSINESS_IBAN: "NL55 MLLE 0123 4567 89" },
    now: () => new Date("2026-12-04T10:00:00.123Z"),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 201, json: async () => ({ id: "badrt_1", status: "pending-review" }) };
    }
  });

  const draft = await mollie.createDraftTransfer({ name: "Anna", iban: "NL21INGB0109644271", amount: 100.1, description: "ORD-1 CS-1", idempotencyKey: "KCP-x" });
  assert.equal(draft.id, "badrt_1");
  const { url, init } = calls[0];
  assert.equal(url, "https://api.mollie.com/v2/business-accounts/draft-transfers");
  assert.deepEqual(JSON.parse(init.body), {
    debtorIban: "NL55MLLE0123456789",
    creditor: { fullName: "Anna", account: { iban: "NL21INGB0109644271" } },
    amount: { currency: "EUR", value: "100.10" },
    description: "ORD-1 CS-1"
  });
  assert.equal(init.headers["Idempotency-Key"], "KCP-x");
  assert.equal(init.headers["X-Client-Signed-At"], "2026-12-04T10:00:00.123Z");
  const payload = signaturePayload({ method: "POST", url, signedAt: "2026-12-04T10:00:00.123Z", idempotencyKey: "KCP-x", body: init.body });
  assert.equal(crypto.verify(null, Buffer.from(payload), publicKey, Buffer.from(init.headers["X-Client-Signature"], "base64")), true);
});

test("Mollie errors come back as a readable message", async () => {
  const mollie = createMollieBusiness({
    env: { MOLLIE_BUSINESS_TOKEN: "access_test", MOLLIE_BUSINESS_IBAN: "NL55MLLE0123456789" },
    fetchImpl: async () => ({ ok: false, status: 422, json: async () => ({ detail: "The creditor IBAN is invalid", field: "creditor.account.iban" }) })
  });
  await assert.rejects(mollie.createDraftTransfer({ name: "A", iban: "X", amount: 1, description: "d" }), /creditor IBAN is invalid \(creditor\.account\.iban\)/);
});

function fakeAirtable(units, sellers) {
  const updates = [];
  return {
    updates,
    async byIds(table, ids) {
      const src = table === "Sellers Database" ? sellers : table === "Inventory Units" ? units : {};
      return new Map(ids.filter((id) => src[id]).map((id) => [id, src[id]]));
    },
    async update(table, id, fields) { updates.push({ table, id, fields }); }
  };
}

const unit = (item, amount, seller) => ({
  "Item ID": item, "Final Purchase Price": amount, "Payment Status": "To Pay", "Seller ID": [seller], "Ticket Number": `ORD-0${item.slice(-5)}`
});

test("payPayoutsViaMollie: a draft per payment; bulk gets total (code), a failed seller stays on To Pay", async () => {
  const airtable = fakeAirtable(
    {
      recAAAAAAAAAAAAA1: unit("CS-10001", 100, "recSELLERAAAAAAA1"),
      recAAAAAAAAAAAAA2: unit("CS-10002", 60.5, "recSELLERAAAAAAA2"),
      recAAAAAAAAAAAAA3: unit("CS-10003", 39.5, "recSELLERAAAAAAA2"),
      recAAAAAAAAAAAAA4: unit("CS-10004", 25, "recSELLERAAAAAAA3")
    },
    {
      recSELLERAAAAAAA1: { "Seller ID": "SE-1", "Full Name": "Anna", "Payout Info": "NL21 INGB 0109 6442 71" },
      recSELLERAAAAAAA2: { "Seller ID": "SE-2", "Company Name": "Monday BV", "Payout Info": "DE89 3704 0044 0532 0130 00" },
      recSELLERAAAAAAA3: { "Seller ID": "SE-3", "Full Name": "Kees", "Payout Info": "NL91 ABNA 0417 1643 00" }
    }
  );
  const sent = [];
  const mollie = {
    async createDraftTransfer(t) {
      if (t.name === "Kees") throw new Error("Mollie: insufficient balance");
      sent.push(t);
      return { id: `badrt_${sent.length}`, status: "pending-review" };
    }
  };

  const result = await payPayoutsViaMollie({
    payments: [{ ids: ["recAAAAAAAAAAAAA1"] }, { ids: ["recAAAAAAAAAAAAA2", "recAAAAAAAAAAAAA3"], code: "mon20260412" }, { ids: ["recAAAAAAAAAAAAA4"] }],
    airtable,
    mollie
  });

  assert.equal(result.count, 2);
  assert.equal(result.total, 200);
  assert.deepEqual(sent.map((t) => [t.name, t.iban, t.amount, t.description]), [
    ["Anna", "NL21INGB0109644271", 100, "ORD-010001 CS-10001"],
    ["Monday BV", "DE89370400440532013000", 100, "MON20260412"]
  ]);
  assert.notEqual(sent[0].idempotencyKey, sent[1].idempotencyKey);
  assert.deepEqual(airtable.updates.map((u) => [u.id, u.fields]), [
    ["recAAAAAAAAAAAAA1", { "Payment Status": "Paid" }],
    ["recAAAAAAAAAAAAA2", { "Payment Status": "Paid", "Payment Note": "100 (MON20260412)" }],
    ["recAAAAAAAAAAAAA3", { "Payment Status": "Paid", "Payment Note": "100 (MON20260412)" }]
  ]);
  assert.deepEqual(result.failed, [{ name: "Kees", amount: 25, items: ["CS-10004"], error: "Mollie: insufficient balance" }]);
});

test("accountStatus reads the account and balance and checks the IBAN in the env", async () => {
  const body = { _embedded: { businessAccounts: [{ id: "ba_1", status: "active", accountDetails: { name: "Payout by Kickz Caviar", iban: "NL95MLLE1234567890" }, balance: { total: { currency: "EUR", value: "5000.00" } } }] } };
  const fetchImpl = async (url) => {
    assert.equal(url, "https://api.mollie.com/v2/business-accounts/accounts");
    return { ok: true, status: 200, json: async () => body };
  };
  const ok = await createMollieBusiness({ env: { MOLLIE_BUSINESS_TOKEN: "access_t", MOLLIE_BUSINESS_IBAN: "NL95 MLLE 1234 5678 90" }, fetchImpl }).accountStatus();
  assert.deepEqual(ok, { id: "ba_1", iban: "NL95MLLE1234567890", name: "Payout by Kickz Caviar", status: "active", balance: 5000, ibanMatches: true });
  const off = await createMollieBusiness({ env: { MOLLIE_BUSINESS_TOKEN: "access_t", MOLLIE_BUSINESS_IBAN: "NL21INGB0109644271" }, fetchImpl }).accountStatus();
  assert.equal(off.ibanMatches, false);
});
