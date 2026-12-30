import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { confirmsTo, createLimiter, createWebsiteLead, isWebsiteOrigin, leadHtml, mailAddress, readLead } from "../websiteLead.js";

const good = { name: "Test", email: "test@example.com", company: "Shop, shop.example", message: "Hi\nthere" };

async function withServer(options, run) {
  const sent = [];
  const app = express();
  app.use(express.json());
  app.use(createWebsiteLead({ from: "a@lojiq.io", to: "inbox@lojiq.io", sendMail: async (mail) => sent.push(mail), ...options }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/website/lead`;
  const post = (body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://lojiq.io" }, body: JSON.stringify(body) });
  try { await run({ post, sent, url }); } finally { server.close(); }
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
