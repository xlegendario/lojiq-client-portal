import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { calculate, confirmsTo, createLimiter, createWebsiteLead, isWebsiteOrigin, leadHtml, mailAddress, readCalculation, readLead, resultMail } from "../websiteLead.js";

const good = { name: "Test", email: "test@example.com", company: "Shop, shop.example", message: "Hi\nthere" };

async function withServer(options, run) {
  const sent = [];
  const app = express();
  app.use(express.json());
  app.use(createWebsiteLead({ from: "a@lojiq.io", to: "inbox@lojiq.io", sendMail: async (mail) => sent.push(mail), ...options }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/website/lead`;
  const post = (body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://lojiq.io" }, body: JSON.stringify(body) });
  const calc = (body) => fetch(url.replace("lead", "calculator"), { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://lojiq.io" }, body: JSON.stringify(body) });
  try { await run({ post, calc, sent, url }); } finally { server.close(); }
}

test("a request goes to our inbox, with the visitor as reply-to only", () => withServer({}, async ({ post, sent }) => {
  const res = await post({ ...good, to: "stranger@example.com" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://lojiq.io");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "inbox@lojiq.io");
  assert.equal(sent[0].replyTo, good.email);
  assert.match(sent[0].text, /Hi\nthere/);
}));

test("the sender may be set with a name around it", () => withServer({ from: "Lojiq Portal <a@lojiq.io>" }, async ({ post, sent }) => {
  await post(good);
  assert.equal(sent[0].from.email, "a@lojiq.io");
  assert.equal(mailAddress("a@lojiq.io"), "a@lojiq.io");
}));

test("what a visitor types is shown as text, never as markup", () => withServer({}, async ({ post, sent }) => {
  await post({ ...good, company: "<img src=x>", message: "<b>a</b>\nb" });
  assert.ok(!sent[0].html.includes("<img src=x>"));
  assert.match(sent[0].html, /&lt;b&gt;a&lt;\/b&gt;<br>b/);
  assert.match(leadHtml({ ...good, message: "" }), /No message left/);
}));

test("the store's website is optional", () => withServer({}, async ({ post, sent }) => {
  assert.equal((await post({ ...good, storeUrl: "shop.example" })).status, 200);
  assert.match(sent[0].html, /Website<[^]*shop\.example/);
  assert.match(sent[0].text, /Website: shop\.example/);
  assert.equal((await post(good)).status, 200);
  assert.ok(!sent[1].html.includes(">Website<"));
}));

test("a phone number is passed on", () => withServer({}, async ({ post, sent }) => {
  await post({ ...good, phone: "+31 6 00000000" });
  assert.match(sent[0].html, /Phone<[^]*\+31 6 00000000/);
  assert.match(sent[0].text, /Phone: \+31 6 00000000/);
}));

test("the visitor gets a confirmation with fixed text only", () => withServer({ confirms: confirmsTo("all") }, async ({ post, sent }) => {
  await post({ ...good, name: "Buy pills", message: "evil.example" });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].to, good.email);
  assert.equal(sent[1].replyTo, "inbox@lojiq.io");
  assert.ok(!/pills|evil/i.test(sent[1].html + sent[1].text + sent[1].subject));
  await post(good);
  await post(good);
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(sent.filter((mail) => mail.to === good.email).length, 2);
}));

test("a failed confirmation does not fail the request", () => {
  let n = 0;
  return withServer({ confirms: () => true, sendMail: async () => { if (++n === 2) throw new Error("no"); } }, async ({ post }) => {
    assert.equal((await post(good)).status, 200);
  });
});

test("confirmations are off until switched on", () => {
  assert.ok(!confirmsTo(undefined)("a@b.nl"));
  assert.ok(confirmsTo("x@y.nl, A@b.nl")("a@B.nl"));
  assert.ok(!confirmsTo("a@b.nl")("c@b.nl"));
});

test("the hidden field drops the mail", () => withServer({}, async ({ post, sent }) => {
  assert.equal((await post({ ...good, website: "spam" })).status, 200);
  assert.equal(sent.length, 0);
}));

test("a failed mail is reported, never shown as sent", () => withServer({ sendMail: async () => { throw new Error("no"); } }, async ({ post }) => {
  assert.equal((await post(good)).status, 502);
}));

test("too many requests are refused", () => withServer({ allow: createLimiter({ perVisitor: 1 }) }, async ({ post, sent }) => {
  await post(good);
  assert.equal((await post(good)).status, 429);
  assert.equal(sent.length, 1);
}));

test("the browser may ask first", () => withServer({}, async ({ url }) => {
  const res = await fetch(url, { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), null);
}));

test("fields are checked", () => {
  assert.ok(readLead({ ...good, email: "nope" }).error);
  assert.ok(readLead({ ...good, name: " " }).error);
  assert.ok(readLead({ ...good, name: ["x"] }).error);
  assert.ok(readLead({ ...good, message: "x".repeat(4001) }).error);
  assert.equal(readLead({ ...good, company: "Shop\r\nBcc: x" }).lead.company, "Shop Bcc: x");
});

test("only our own site", () => {
  assert.ok(isWebsiteOrigin("https://www.lojiq.io"));
  assert.ok(isWebsiteOrigin("https://lojiq-website-ab12.onrender.com"));
  assert.ok(!isWebsiteOrigin("https://lojiq.io.evil.com"));
  assert.ok(!isWebsiteOrigin(undefined));
});

const numbers = { email: "test@example.com", orders: 200, value: 180, margin: 15, sourced: 25, minutes: 20 };

test("the calculator adds up", () => {
  const { revenue, profit, hours } = calculate(numbers);
  assert.deepEqual([revenue, profit, Math.round(hours)], [3600, 540, 17]);
});

test("a calculation goes to us and the result to the visitor", () => withServer({ confirms: () => true }, async ({ calc, sent }) => {
  const res = await calc({ ...numbers, news: true, message: "evil.example" });
  assert.equal(res.headers.get("access-control-allow-origin"), "https://lojiq.io");
  assert.deepEqual(await res.json(), { ok: true, mailed: true });
  assert.deepEqual(sent.map((mail) => mail.to), ["inbox@lojiq.io", numbers.email]);
  assert.match(sent[0].text, /News by email: Yes/);
  // A year is worked out before rounding: 16.67 hours a month is 200 a year, not 204
  assert.match(sent[1].text, /gross profit: €6,480 a year/);
  assert.match(sent[1].text, /time savings: 200 hours a year/);
  assert.match(sent[1].html, /€6,480/);
  // 200 hours at €20, shown apart from the profit and never added to it
  for (const body of [sent[1].text, sent[1].html]) {
    assert.match(body, /Estimated value: €4,000/);
    assert.match(body, /Based on €20 per hour saved/);
    assert.match(body, /€333 in estimated time value/);
    assert.match(body, /Just 44 of our best-selling styles, with one pair per available size/);
    assert.match(body, /Our full catalogue includes 9,700\+ styles/);
    assert.ok(!/10,480|10,500/.test(body));
  }
  const [report] = sent[1].attachments;
  assert.equal(report.filename, "Lojiq - Your Growth Report.pdf");
  assert.equal(report.type, "application/pdf");
  assert.equal(Buffer.from(report.content, "base64").subarray(0, 5).toString(), "%PDF-");
  assert.equal(sent[0].attachments, undefined);
  assert.ok(!/evil/.test(JSON.stringify(sent)));
}));

test("the page hears it when the result was not mailed", () => withServer({}, async ({ calc, sent }) => {
  assert.deepEqual(await (await calc(numbers)).json(), { ok: true, mailed: false });
  assert.equal(sent.length, 1);
}));

test("the report is one page, also with the smallest and largest numbers", async () => {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  for (const input of [
    { orders: 0, value: 50, margin: 1, sourced: 0, minutes: 5 },
    { orders: 2000, value: 500, margin: 50, sourced: 100, minutes: 90 }
  ]) {
    const mail = await resultMail(input);
    const pdf = await getDocument({ data: new Uint8Array(Buffer.from(mail.attachments[0].content, "base64")), verbosity: 0 }).promise;
    assert.equal(pdf.numPages, 1);
    const { items } = await (await pdf.getPage(1)).getTextContent();
    const words = items.map((item) => item.str).join(" ");
    for (const { str, transform, width } of items) assert.ok(transform[4] >= 43 && transform[4] + width <= 552, `"${str}" runs outside the margin`);
    const fonts = Buffer.from(mail.attachments[0].content, "base64").toString("latin1");
    assert.ok(/FontFile2/.test(fonts) && !/\/BaseFont \/Helvetica/.test(fonts), "the font must travel inside the PDF");
    assert.match(words, /not guaranteed results/);
    // The mail and the report show the same amounts, and the button in the report works
    for (const amount of mail.text.match(/€[\d,]+|[\d,]+ hours/g)) assert.ok(words.includes(amount), amount);
    const links = (await (await pdf.getPage(1)).getAnnotations()).map((item) => item.url);
    assert.deepEqual(links, ["https://lojiq.io/#contact"]);
  }
});

test("one address gets at most two results an hour", () => withServer({ confirms: () => true }, async ({ calc, sent }) => {
  for (let i = 0; i < 3; i++) await calc(numbers);
  assert.equal(sent.filter((mail) => mail.to === numbers.email).length, 2);
}));

test("calculator input is checked", () => withServer({}, async ({ calc, sent }) => {
  for (const bad of [{ email: "nope" }, { email: ["a@b.nl"] }, { orders: "200" }, { orders: 1e9 }, { margin: null }]) {
    assert.ok(readCalculation({ ...numbers, ...bad }).error);
    assert.equal((await calc({ ...numbers, ...bad })).status, 400);
  }
  await calc({ ...numbers, website: "spam" });
  assert.equal(sent.length, 0);
}));
