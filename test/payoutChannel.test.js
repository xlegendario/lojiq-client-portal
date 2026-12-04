import test from "node:test";
import assert from "node:assert/strict";
import { payoutChannel, saveSellerIban } from "../admin/adminPayouts.js";

test("payout channel from Payout Info: IBAN, PayPal or missing", () => {
  assert.deepEqual(payoutChannel("NL21 INGB 0109 6442 71 t.n.v. Kickz"), { kind: "iban", iban: "NL21INGB0109644271" });
  assert.deepEqual(payoutChannel("PayPal: jan@example.com"), { kind: "paypal", address: "jan@example.com" });
  assert.deepEqual(payoutChannel("jan.de.vries@gmail.com"), { kind: "paypal", address: "jan.de.vries@gmail.com" });
  assert.deepEqual(payoutChannel("paypal"), { kind: "paypal", address: "paypal" });
  assert.deepEqual(payoutChannel(""), { kind: "missing", text: "" });
  // An IBAN with a typo is no IBAN.
  assert.equal(payoutChannel("NL21 INGB 0109 6442 72").kind, "missing");
  // An IBAN wins over an e-mail next to it.
  assert.equal(payoutChannel("NL21INGB0109644271 / jan@example.com").kind, "iban");
});

const fakeAirtable = (payoutInfo) => {
  const updates = [];
  return {
    updates,
    byIds: async (table, ids) => new Map(ids.map((id) => [id, { "Payout Info": payoutInfo }])),
    update: async (table, id, fields) => { updates.push({ table, id, fields }); }
  };
};

test("an IBAN filled in is kept on the seller without losing what was there", async () => {
  const empty = fakeAirtable("");
  assert.equal((await saveSellerIban({ airtable: empty, sellerRecordId: "recAAAAAAAAAAAAAA", iban: "nl21 ingb 0109 6442 71" })).iban, "NL21INGB0109644271");
  assert.deepEqual(empty.updates, [{ table: "Sellers Database", id: "recAAAAAAAAAAAAAA", fields: { "Payout Info": "NL21 INGB 0109 6442 71" } }]);

  const old = fakeAirtable("Tikkie naar 06-12345678");
  await saveSellerIban({ airtable: old, sellerRecordId: "recAAAAAAAAAAAAAA", iban: "NL21INGB0109644271" });
  assert.equal(old.updates[0].fields["Payout Info"], "Tikkie naar 06-12345678\nIBAN: NL21 INGB 0109 6442 71");

  const same = fakeAirtable("NL21INGB0109644271");
  await saveSellerIban({ airtable: same, sellerRecordId: "recAAAAAAAAAAAAAA", iban: "NL21INGB0109644271" });
  assert.equal(same.updates.length, 0);

  await assert.rejects(saveSellerIban({ airtable: fakeAirtable(""), sellerRecordId: "recAAAAAAAAAAAAAA", iban: "NL21INGB0109644272" }), /not a valid IBAN/);
  await assert.rejects(saveSellerIban({ airtable: fakeAirtable("NL91ABNA0417164300"), sellerRecordId: "recAAAAAAAAAAAAAA", iban: "NL21INGB0109644271" }), /already has/);
});
