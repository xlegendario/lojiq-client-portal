import test from "node:test";
import assert from "node:assert/strict";

import { buildPain001, ibanFrom, sepaText, validIban } from "../admin/sepaExport.js";
import { exportPayouts } from "../admin/adminPayouts.js";

test("validIban checks length and the mod-97 sum", () => {
  assert.equal(validIban("NL21INGB0109644271"), true);
  assert.equal(validIban("NL21 INGB 0109 6442 71"), true);
  assert.equal(validIban("NL22INGB0109644271"), false);
  assert.equal(validIban("DE89370400440532013000"), true);
  assert.equal(validIban("NL21INGB010964427"), false);
});

test("ibanFrom reads the IBAN out of free Payout Info text", () => {
  assert.equal(ibanFrom("NL21 INGB 0109 6442 71 t.n.v. Kickz"), "NL21INGB0109644271");
  assert.equal(ibanFrom("IBAN: de89 3704 0044 0532 0130 00 (Max)"), "DE89370400440532013000");
  assert.equal(ibanFrom("Name: Jan\nNL21-INGB-0109-6442-71"), "NL21INGB0109644271");
  assert.equal(ibanFrom("paypal: someone@example.com"), "");
  assert.equal(ibanFrom("Marktplaats/GOAT/Stockx, dus niet nodig"), "");
  assert.equal(ibanFrom(""), "");
});

test("sepaText drops accents and characters banks refuse", () => {
  assert.equal(sepaText("Jürgen & Zoë_Shop!", 70), "Jurgen + Zoe Shop");
  assert.equal(sepaText("x".repeat(200), 140).length, 140);
});

test("buildPain001 writes one transaction per payment, batch booking off", () => {
  const out = buildPain001({
    messageId: "KCP-1",
    createdAt: new Date("2026-11-30T10:00:00Z"),
    executionDate: "2026-12-01",
    payments: [
      { endToEnd: "CS-1", amount: 100.1, name: "Seller A", iban: "NL21INGB0109644271", description: "ORD-030635 CS-1" },
      { endToEnd: "MON20263011", amount: 50.2, name: "Seller <B>", iban: "DE89370400440532013000", description: "MON20263011" }
    ]
  });
  assert.match(out, /pain\.001\.001\.03/);
  assert.equal((out.match(/<CdtTrfTxInf>/g) || []).length, 2);
  assert.match(out, /<CtrlSum>150\.30<\/CtrlSum>/);
  assert.match(out, /<BtchBookg>false<\/BtchBookg>/);
  assert.match(out, /<ReqdExctnDt>2026-12-01<\/ReqdExctnDt>/);
  assert.match(out, /<Nm>Seller B<\/Nm>/);
  assert.match(out, /<IBAN>NL21INGB0109644271<\/IBAN>[\s\S]*<IBAN>NL21INGB0109644271<\/IBAN>/);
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

const unit = (item, amount, seller, extra = {}) => ({
  "Item ID": item, "Final Purchase Price": amount, "Payment Status": "To Pay", "Seller ID": [seller], "Ticket Number": `ORD-0${item.slice(-5)}`, ...extra
});

test("exportPayouts: one transfer per unit or per bulk; every unit gets the batch id as Payment Note", async () => {
  const airtable = fakeAirtable(
    {
      recAAAAAAAAAAAAA1: unit("CS-10001", 100, "recSELLERAAAAAAA1"),
      recAAAAAAAAAAAAA2: unit("CS-10002", 60.5, "recSELLERAAAAAAA2"),
      recAAAAAAAAAAAAA3: unit("CS-10003", 39.5, "recSELLERAAAAAAA2")
    },
    {
      recSELLERAAAAAAA1: { "Seller ID": "SE-1", "Full Name": "Anna", "Payout Info": "NL21 INGB 0109 6442 71" },
      recSELLERAAAAAAA2: { "Seller ID": "SE-2", "Company Name": "Monday BV", "Payout Info": "DE89 3704 0044 0532 0130 00" }
    }
  );
  const result = await exportPayouts({
    payments: [{ ids: ["recAAAAAAAAAAAAA1"] }, { ids: ["recAAAAAAAAAAAAA2", "recAAAAAAAAAAAAA3"], code: "mon20263011" }],
    executionDate: "2026-12-01", today: "2026-11-30", markPaid: true, airtable
  });
  assert.equal(result.count, 2);
  assert.equal(result.total, 200);
  assert.match(result.xml, /<Ustrd>ORD-010001 CS-10001<\/Ustrd>/);
  assert.match(result.xml, /<Ustrd>MON20263011<\/Ustrd>/);
  assert.match(result.xml, /<InstdAmt Ccy="EUR">100\.00<\/InstdAmt>/);
  // ING books the file as one batch payment: its id is every unit's Payment Note.
  assert.match(result.batch, /^KCP-\d{14}$/);
  assert.deepEqual(airtable.updates.map((u) => u.fields), Array(3).fill({ "Payment Status": "Paid", "Payment Note": `200 (${result.batch})` }));
});

test("exportPayouts refuses without IBAN, off To Pay, a past date, or a bulk over two sellers", async () => {
  const units = {
    recAAAAAAAAAAAAA1: unit("CS-10001", 100, "recSELLERAAAAAAA1"),
    recAAAAAAAAAAAAA2: unit("CS-10002", 50, "recSELLERAAAAAAA2"),
    recAAAAAAAAAAAAA3: unit("CS-10003", 50, "recSELLERAAAAAAA3", { "Payment Status": "Paid" })
  };
  const sellers = {
    recSELLERAAAAAAA1: { "Seller ID": "SE-1", "Full Name": "Anna", "Payout Info": "NL21INGB0109644271" },
    recSELLERAAAAAAA2: { "Seller ID": "SE-2", "Full Name": "Bob", "Payout Info": "paypal bob@example.com" },
    recSELLERAAAAAAA3: { "Seller ID": "SE-3", "Full Name": "Cas", "Payout Info": "NL21INGB0109644271" }
  };
  const run = (payments, executionDate = "2026-12-01") => exportPayouts({ payments, executionDate, today: "2026-11-30", airtable: fakeAirtable(units, sellers) });
  await assert.rejects(run([{ ids: ["recAAAAAAAAAAAAA2"] }]), /no valid IBAN/);
  await assert.rejects(run([{ ids: ["recAAAAAAAAAAAAA3"] }]), /not on To Pay/);
  await assert.rejects(run([{ ids: ["recAAAAAAAAAAAAA1"] }], "2026-11-29"), /from today on/);
  await assert.rejects(run([{ ids: ["recAAAAAAAAAAAAA1", "recAAAAAAAAAAAAA2"], code: "AB20263011" }]), /IBAN|one seller/);
  await assert.rejects(run([{ ids: ["recAAAAAAAAAAAAA1"] }, { ids: ["recAAAAAAAAAAAAA1"] }]), /two payments/);
});
