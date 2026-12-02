// admin/sepaExport.js
//
// Seller payouts as a SEPA credit transfer file (pain.001.001.03), the batch
// file ING Zakelijk imports: upload it, check the batch, approve it once
// (30-11-2026). One payment per transfer: a single unit, or a seller's units
// together as a bulk payment with a code in its description.
//
// Batch booking is asked off, but ING Zakelijk books the file as one
// "Verzamelbetaling" anyway ("Batch ID: <MsgId>", seen 02-12-2026). The units
// therefore get the batch id as Payment Note, and the Rompslomp linking books
// that one bank line over their purchases (batchIdIn in rompslompLinking.js).

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

export const DEBTOR = {
  name: "Payout by Kickz Caviar B.V.",
  iban: "NL21INGB0109644271",
  bic: "INGBNL2A"
};

// IBAN lengths of the SEPA countries.
const IBAN_LENGTHS = {
  AD: 24, AT: 20, BE: 16, BG: 22, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18, EE: 20, ES: 24, FI: 18, FR: 27,
  GB: 22, GI: 23, GR: 27, HR: 21, HU: 28, IE: 22, IS: 26, IT: 27, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27,
  MT: 31, NL: 18, NO: 15, PL: 28, PT: 25, RO: 24, SE: 24, SI: 19, SK: 24, SM: 27, VA: 22
};

export function validIban(iban) {
  const s = text(iban).toUpperCase().replace(/\s+/g, "");
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(s) || IBAN_LENGTHS[s.slice(0, 2)] !== s.length) return false;
  const digits = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

/**
 * The IBAN in a seller's Payout Info, which is free text: "NL21 INGB 0109 6442
 * 71 t.n.v. …", "IBAN: DE89…". Only a number that passes the check counts;
 * PayPal addresses and notes give "".
 */
export function ibanFrom(payoutInfo) {
  const raw = text(payoutInfo).toUpperCase();
  for (const m of raw.matchAll(/\b([A-Z]{2})\s?(\d{2})/g)) {
    const length = IBAN_LENGTHS[m[1]];
    if (!length) continue;
    // Read on from here, spaces, dots and dashes left out, as far as the country's length.
    const tail = raw.slice(m.index).replace(/[\s.\-]/g, "");
    const candidate = tail.slice(0, length);
    if (/^[A-Z0-9]+$/.test(candidate) && validIban(candidate)) return candidate;
  }
  return "";
}

/** The characters every SEPA bank accepts; accents are dropped, the rest becomes a space. */
export function sepaText(value, max) {
  const s = text(value)
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/&/g, "+")
    .replace(/[^A-Za-z0-9/\-?:().,'+ ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.slice(0, max).trim();
}

const xml = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const amount = (n) => (Math.round(Number(n) * 100) / 100).toFixed(2);

/**
 * payments: [{ endToEnd, amount, name, iban, description }]
 * executionDate: "YYYY-MM-DD"; messageId: unique per file (max 35).
 */
export function buildPain001({ messageId, createdAt = new Date(), executionDate, payments, debtor = DEBTOR }) {
  if (!payments.length) throw new Error("No payments.");
  const total = amount(payments.reduce((sum, p) => sum + Math.round(Number(p.amount) * 100), 0) / 100);
  const id = sepaText(messageId, 35);
  const created = createdAt.toISOString().slice(0, 19);

  const lines = payments.map((p) => `
      <CdtTrfTxInf>
        <PmtId><EndToEndId>${xml(sepaText(p.endToEnd, 35) || "NOTPROVIDED")}</EndToEndId></PmtId>
        <Amt><InstdAmt Ccy="EUR">${amount(p.amount)}</InstdAmt></Amt>
        <Cdtr><Nm>${xml(sepaText(p.name, 70))}</Nm></Cdtr>
        <CdtrAcct><Id><IBAN>${xml(p.iban)}</IBAN></Id></CdtrAcct>
        <RmtInf><Ustrd>${xml(sepaText(p.description, 140))}</Ustrd></RmtInf>
      </CdtTrfTxInf>`).join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <CstmrCdtTrfInitn>
    <GrpHdr>
      <MsgId>${xml(id)}</MsgId>
      <CreDtTm>${created}</CreDtTm>
      <NbOfTxs>${payments.length}</NbOfTxs>
      <CtrlSum>${total}</CtrlSum>
      <InitgPty><Nm>${xml(sepaText(debtor.name, 70))}</Nm></InitgPty>
    </GrpHdr>
    <PmtInf>
      <PmtInfId>${xml(id)}</PmtInfId>
      <PmtMtd>TRF</PmtMtd>
      <BtchBookg>false</BtchBookg>
      <NbOfTxs>${payments.length}</NbOfTxs>
      <CtrlSum>${total}</CtrlSum>
      <PmtTpInf><SvcLvl><Cd>SEPA</Cd></SvcLvl></PmtTpInf>
      <ReqdExctnDt>${executionDate}</ReqdExctnDt>
      <Dbtr><Nm>${xml(sepaText(debtor.name, 70))}</Nm></Dbtr>
      <DbtrAcct><Id><IBAN>${xml(debtor.iban)}</IBAN></Id></DbtrAcct>
      <DbtrAgt><FinInstnId><BIC>${xml(debtor.bic)}</BIC></FinInstnId></DbtrAgt>
      <ChrgBr>SLEV</ChrgBr>${lines}
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>
`;
}
