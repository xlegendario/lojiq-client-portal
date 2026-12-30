import express from "express";

/*
 * The "Book a call" form on lojiq.io.
 *
 * The website is static files, so it cannot send mail itself. It posts here
 * and the request goes to Lojiq's own inbox; nothing is stored. The visitor's
 * address is only the reply-to: nothing is ever mailed to it, so the form
 * cannot be used to send mail to strangers.
 */

const FIELDS = { name: 120, email: 200, company: 250, message: 4000 };
const HOUR = 60 * 60 * 1000;

const oneLine = (value) => value.replace(/[\r\n\t]+/g, " ").trim();

export function readLead(body) {
  const lead = {};

  for (const [field, max] of Object.entries(FIELDS)) {
    const value = body?.[field] ?? "";
    if (typeof value !== "string" || value.length > max) return { error: `Please check the field "${field}".` };
    lead[field] = field === "message" ? value.trim() : oneLine(value);
  }

  if (!lead.name || !lead.company) return { error: "Please fill in your name and your store." };
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(lead.email)) return { error: "Please check your email address." };

  return { lead };
}

// The setting may be written as "Lojiq <noreply@example.com>"; SendGrid's API wants the bare address.
export function mailAddress(value) {
  const text = String(value || "").trim().replace(/^["']|["']$/g, "");
  return (text.match(/<([^<>]+)>/)?.[1] ?? text).trim();
}

export function isWebsiteOrigin(origin) {
  return /^https:\/\/((www\.)?lojiq\.io|lojiq-website(-[a-z0-9]+)*\.onrender\.com)$/.test(origin || "");
}

// Per visitor and in total: the visitor's address can be made up, the total cannot.
export function createLimiter({ perVisitor = 5, total = 60, now = Date.now } = {}) {
  let hits = [];

  return (visitor) => {
    hits = hits.filter((hit) => now() - hit.at < HOUR);
    if (hits.length >= total || hits.filter((hit) => hit.visitor === visitor).length >= perVisitor) return false;
    hits.push({ visitor, at: now() });
    return true;
  };
}

export function createWebsiteLead({ sendMail, from, to, allow = createLimiter() }) {
  const router = express.Router();
  const route = "/api/website/lead";

  router.use(route, (req, res, next) => {
    res.vary("Origin");
    if (isWebsiteOrigin(req.headers.origin)) {
      res.set({
        "Access-Control-Allow-Origin": req.headers.origin,
        "Access-Control-Allow-Methods": "POST",
        "Access-Control-Allow-Headers": "Content-Type"
      });
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  router.post(route, async (req, res) => {
    // A field people never see. Filled in means a bot, which is told it worked.
    if (req.body?.website) return res.json({ ok: true });

    const { lead, error } = readLead(req.body);
    if (error) return res.status(400).json({ error });

    const visitor = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
    if (!allow(visitor)) return res.status(429).json({ error: "Too many requests. Please email us instead." });

    try {
      await sendMail({
        to,
        from: { email: mailAddress(from), name: "Lojiq website" },
        replyTo: lead.email,
        subject: `Call request: ${lead.company}`,
        text: [
          "New call request from lojiq.io",
          "",
          `Name: ${lead.name}`,
          `Email: ${lead.email}`,
          `Store: ${lead.company}`,
          "",
          lead.message || "(no message)"
        ].join("\n")
      });
      res.json({ ok: true });
    } catch (err) {
      console.error("Website lead not sent:", err.message);
      res.status(502).json({ error: "Your request could not be sent. Please email us instead." });
    }
  });

  return router;
}
