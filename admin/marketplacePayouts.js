// admin/marketplacePayouts.js
//
// Finance › Marketplace Payouts: one page for every marketplace that pays
// many orders at once and writes the invoice itself. The platform is picked
// on the page; what differs per platform (its PDF, its fees, its VAT) lives
// in its own store, which all have the same shape:
//
//   preview(pdf)      the plan for one payout, nothing booked
//   book(pdf, {by})   → a job, status(id) follows it
//   overview({fresh}) every payout and how far it is
//   pdf(number)       the kept PDF
//   fetchPdf(number)  optional: the PDF from the platform's own API, so a
//                     payout can be checked and booked without dropping it
//
// Adding a platform: write its store, add it in adminRouter.js, give it a
// place in PLATFORMS of private/admin-marketplace-payouts.html, and its
// rules in rompslompLinking.js.

import express from "express";
import fs from "fs";

const PAGE = "/admin/marketplace-payouts";
const API = "/api/admin/marketplace-payouts/:platform";

export function mountMarketplacePayouts(router, { platforms, audit, pageFile }) {
  const page = pageFile && fs.existsSync(pageFile) ? fs.readFileSync(pageFile, "utf8") : "";
  const pdfBody = express.raw({ type: ["application/pdf", "application/octet-stream"], limit: "8mb" });

  router.get([PAGE, `${PAGE}/`], (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.type("html").send(page);
  });
  // The page was Woovin's alone until December 2026.
  router.get(["/admin/woovin-payouts", "/admin/woovin-payouts/"], (req, res) => res.redirect(`${PAGE}?platform=woovin`));

  const on = (work) => async (req, res) => {
    const platform = Object.hasOwn(platforms, req.params.platform) ? platforms[req.params.platform] : null;
    if (!platform) return res.status(404).json({ error: "That platform has no payouts page." });
    try {
      await work(req, res, platform);
    } catch (err) {
      const status = Number(err?.status) || 500;
      if (status >= 500) console.error(`[admin ${req.params.platform} payouts]`, err.message);
      res.status(status).json({ error: err?.status ? err.message : `${platform.label} payouts failed: ${err.message}` });
    }
  };

  // The PDF of this request: the one dropped, or ?n=<payout> from the platform.
  async function pdfOf(req, { store, label }) {
    if (Buffer.isBuffer(req.body) && req.body.length) return req.body;
    if (req.query.n && store.fetchPdf) return store.fetchPdf(String(req.query.n));
    throw Object.assign(new Error(`Drop the ${label} payout PDF on the page.`), { status: 400 });
  }

  router.post(`${API}/preview`, pdfBody, on(async (req, res, platform) => {
    res.json(await platform.store.preview(await pdfOf(req, platform)));
  }));

  router.post(`${API}/book`, pdfBody, on(async (req, res, platform) => {
    const { store, label } = platform;
    const key = req.params.platform;
    const job = store.book(await pdfOf(req, platform), { by: req.admin?.name || req.admin?.email || "" });
    job.promise.then(() => audit?.record({
      actor: req.admin,
      action: job.state === "done" ? `${key}_payout_booked` : `${key}_payout_failed`,
      source: `${key}_payouts`,
      label: `${label} payout #${job.number}`,
      details: { log: job.log, todos: job.todos, error: job.error }
    })).catch(() => {});
    res.json(store.status(job.id));
  }));

  router.get(`${API}/overview`, on(async (req, res, { store }) => {
    res.json(await store.overview({ fresh: req.query.fresh === "1" }));
  }));

  router.get(`${API}/pdf`, on(async (req, res, { store }) => {
    const { filename, pdf } = await store.pdf(req.query.n);
    res.type("application/pdf").set("Content-Disposition", `inline; filename="${filename}"`).send(pdf);
  }));

  router.get(`${API}/status`, on(async (req, res, { store }) => {
    res.json(store.status(req.query.job));
  }));
}
