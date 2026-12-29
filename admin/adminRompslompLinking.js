// Routes, the page and the daily run for linking Rompslomp payments to their
// documents (admin/rompslompLinking.js decides, admin/rompslompWeb.js books).
//
//   GET  /admin/rompslomp-linking               Finance › Rompslomp Linking
//   GET  /api/admin/rompslomp-linking/runs      the last runs, short
//   GET  /api/admin/rompslomp-linking/runs/:id  one run in full
//   GET  /api/admin/rompslomp-linking/last.xlsx a run as Excel (?id=)
//   POST /api/internal/rompslomp/link           {dry, verify, limit, rules, ids}  x-kc-secret
//   GET  /api/internal/rompslomp/link           the run going on, or the last one
//
// Every run is kept in Supabase (rompslomp_link_runs), saved as it goes, so a
// restart of the service (any push) loses nothing but the run itself; a run
// still "running" at start-up is marked interrupted. One run at a time. The
// daily runs start from 06:00 and 14:00 Amsterdam time (Dario, 02-12-2026),
// checked every 15 minutes, so a restart cannot skip one or run one twice.

import express from "express";
import fs from "fs";
import { runLinking } from "./rompslompWeb.js";
import { xlsx } from "./xlsxWriter.js";

const DAILY_HOURS = [6, 14];
const DAILY_BY = "Daily linking";
const text = (v) => (v == null ? "" : String(v)).trim();

const RULE = {
  kruispost_sales: "1. Kruispost → invoice/credit",
  kruispost_purchase: "1. Kruispost → purchase/credit",
  woovin_document: "1. Woovin Kruispost → invoice/credit",
  woovin_fees: "1. Woovin Kruispost → fee expense",
  nordic_document: "1. Nordic Kruispost → invoice/credit",
  nordic_fees: "1. Nordic Kruispost → fee expense",
  bank_invoice: "2. ING in → invoice",
  sneakerask: "2. ING in → invoice (SneakerAsk order no.)",
  bank_expense: "2. ING out → Purchase Order",
  goat_card: "2. GOAT card payment → Purchase Order",
  goat_refund: "2. GOAT refund → purchase credit",
  bank_payment_note: "2. ING out → Payment Note",
  bank_payment_note_bulk: "2. ING out → Payment Note, several purchases",
  woovin_bank: "3. Woovin payout → Kruisposten",
  nordic_bank: "3. Nordic payout → Kruisposten",
  own_transfer: "4. Mollie ↔ ING → Kruisposten",
  mollie_document: "5. Mollie payout → invoice",
  mollie_account: "5. Mollie payout → costs / loan / interest",
  mollie_capital_loan: "5. Mollie Capital loan received",
  mollie_bank: "5. Mollie payout bank line → Kruisposten"
};

// What is kept of a row: enough to read it back, not the whole plan.
const slim = (r) => ({
  payment_id: r.payment_id, paid_at: r.paid_at, amount: r.amount, account: r.account, description: r.description,
  rule: r.rule || "", reference: r.reference || "", reason: r.reason || "", check: Boolean(r.check),
  target: r.target ? { kind: r.target.kind, number: r.target.number, contact: r.target.contact || "", date: r.target.date || "", count: r.target.items?.length || undefined } : null
});

export function linkingWorkbook(run) {
  const done = run.linked || [];
  const row = (r) => [RULE[r.rule] || r.rule, r.paid_at, r.account, r.amount, r.description, r.target?.number || "", r.target?.kind || "", r.target?.contact || "", r.reference || ""];
  const cols = [
    { label: "Rule", width: 36 }, { label: "Paid at", width: 11 }, { label: "Account", width: 12 }, { label: "Amount", type: "money" },
    { label: "Payment description", width: 70 }, { label: "Document", width: 30 }, { label: "Type", width: 10 }, { label: "Contact", width: 28 }, { label: "Reference used", width: 26 }
  ];
  return xlsx([
    {
      name: "For Dario",
      columns: [{ label: "Paid at", width: 11 }, { label: "Account", width: 12 }, { label: "Amount", type: "money" }, { label: "What to do", width: 70 },
        { label: "Payment description", width: 70 }, { label: "Document", width: 28 }, { label: "Contact", width: 26 }],
      rows: [...(run.review || [])].sort((a, b) => Number(b.check) - Number(a.check) || b.paid_at.localeCompare(a.paid_at))
        .map((r) => [r.paid_at, r.account, r.amount, r.reason, r.description, r.target?.number || "", r.target?.contact || ""])
    },
    { name: "Failed", columns: [...cols, { label: "Why", width: 60 }], rows: (run.failed || []).map((r) => [...row(r), r.reason]) },
    { name: run.verify ? "Verified" : run.dry ? "Would link" : "Linked", columns: cols, rows: done.map(row) }
  ]);
}

export function mountRompslompLinking(router, { deps, db = null, internalSecret = "", daily = false, audit = null, pageFile = "" }) {
  const page = pageFile && fs.existsSync(pageFile) ? fs.readFileSync(pageFile, "utf8") : "";
  const stored = Boolean(db?.configured);
  let running = null;
  let last = null;

  // Runs that were going when the service stopped.
  if (stored) {
    db.patch("rompslomp_link_runs?status=eq.running", { status: "interrupted", finished_at: new Date().toISOString(), error: "The service restarted during the run." })
      .catch((err) => console.error("[rompslomp linking] interrupted runs not marked:", err.message));
  }

  const save = async (id, fields) => {
    if (!stored || !id) return;
    const out = { ...fields };
    for (const key of ["linked", "failed", "review"]) {
      if (!out[key]) continue;
      out[key] = out[key].map(slim);
      out[`${key}_count`] = out[key].length;
    }
    await db.patch(`rompslomp_link_runs?id=eq.${id}`, out);
  };

  function start({ dry = true, verify = false, limit = Infinity, rules = null, ids = null, by = "" } = {}) {
    if (running) return running;
    running = { started: new Date().toISOString(), dry, verify, by, id: null };
    const job = running;
    job.promise = (async () => {
      if (stored) {
        const [row] = await db.insert("rompslomp_link_runs", [{ dry, verify, started_by: by }]).catch((err) => {
          console.error("[rompslomp linking] run not stored:", err.message);
          return [];
        });
        job.id = row?.id || null;
      }
      const result = await runLinking({
        deps, dry, verify, limit, rules, ids,
        log: (m) => console.log("[rompslomp linking]", m),
        progress: (state) => save(job.id, state)
      });
      last = { ...result, id: job.id };
      await save(job.id, {
        status: "done", finished_at: new Date().toISOString(), planned: result.planned, by_rule: result.by_rule,
        done_count: result.linked.length + result.failed.length, linked: result.dry && !result.verify ? result.plan : result.linked,
        failed: result.failed, review: result.review, skipped: result.skipped
      }).catch((err) => console.error("[rompslomp linking] result not stored:", err.message));
      console.log("[rompslomp linking]", JSON.stringify({ id: job.id, dry, verify, planned: result.planned, linked: result.linked.length, failed: result.failed.length, review: result.review.length, seconds: result.seconds }));
      if (!dry && result.linked.length) {
        audit?.record?.({ actor: { name: by || "Rompslomp linking", email: "" }, action: "Rompslomp payments linked", source: "rompslomp", recordId: String(job.id || ""), label: `${result.linked.length} payments`, details: { by_rule: result.by_rule, failed: result.failed.length } });
      }
      return result;
    })()
      .catch(async (err) => {
        last = { error: err.message, at: new Date().toISOString(), dry, id: job.id };
        console.error("[rompslomp linking]", err.message);
        await save(job.id, { status: "failed", finished_at: new Date().toISOString(), error: err.message }).catch(() => {});
      })
      .finally(() => { running = null; });
    return job;
  }

  const guard = (req, res) => {
    if (!text(internalSecret) || text(req.headers["x-kc-secret"]) !== text(internalSecret)) {
      res.status(401).json({ error: "Unauthorized" });
      return false;
    }
    return true;
  };

  const summary = (r) => r && (r.error ? r : {
    id: r.id, dry: r.dry, verify: r.verify, at: r.at, seconds: r.seconds, planned: r.planned, by_rule: r.by_rule,
    linked: r.linked.length, failed: r.failed.map((f) => ({ payment_id: f.payment_id, paid_at: f.paid_at, amount: f.amount, document: f.target?.number, reason: f.reason })),
    review: r.review.length, skipped: r.skipped
  });

  const SHORT = "id,started_at,finished_at,status,dry,verify,started_by,planned,done_count,linked_count,failed_count,review_count,by_rule,skipped,error";
  async function runs() {
    if (!stored) return last ? [{ id: last.id, status: last.error ? "failed" : "done", ...summary(last) }] : [];
    const rows = await db.get(`rompslomp_link_runs?select=${SHORT}&order=started_at.desc&limit=10`);
    return rows.map((r) => ({ ...r, running: running?.id === r.id }));
  }
  async function run(id) {
    if (!stored) return last;
    const [row] = await db.get(`rompslomp_link_runs?id=eq.${Number(id)}&select=*`);
    return row || null;
  }
  async function latest() {
    if (!stored) return last;
    const [row] = await db.get("rompslomp_link_runs?status=eq.done&select=*&order=started_at.desc&limit=1");
    return row || null;
  }

  router.get(["/admin/rompslomp-linking", "/admin/rompslomp-linking/"], (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.type("html").send(page);
  });

  router.get("/api/admin/rompslomp-linking/runs", async (req, res) => {
    try {
      res.json({ runs: await runs(), running: running ? { started: running.started, dry: running.dry, verify: running.verify, id: running.id } : null, stored });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  router.get("/api/admin/rompslomp-linking/runs/:id", async (req, res) => {
    try {
      const row = await run(req.params.id);
      if (!row) return res.status(404).json({ error: "No such run." });
      res.json({ run: row });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  const sendXlsx = async (req, res) => {
    try {
      const row = req.query.id ? await run(req.query.id) : await latest();
      if (!row || row.error && !row.review) return res.status(404).json({ error: row?.error || "No finished linking run yet." });
      const day = text(row.started_at || row.at).slice(0, 10);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="rompslomp-linking-${day}.xlsx"`);
      res.send(linkingWorkbook(row));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  };
  router.get("/api/admin/rompslomp-linking/last.xlsx", sendXlsx);
  router.get("/api/internal/rompslomp/link.xlsx", (req, res) => { if (guard(req, res)) sendXlsx(req, res); });

  router.post("/api/internal/rompslomp/link", express.json({ limit: "4kb" }), (req, res) => {
    if (!guard(req, res)) return;
    const body = req.body || {};
    const limit = Number(body.limit) > 0 ? Number(body.limit) : Infinity;
    const rules = Array.isArray(body.rules) && body.rules.length ? body.rules.map(text) : null;
    // ids: only these Rompslomp payments (a trial on chosen ones).
    const ids = Array.isArray(body.ids) && body.ids.length ? body.ids.map(text) : null;
    const job = start({ dry: body.dry !== false, verify: body.verify === true, limit, rules, ids, by: text(body.by) || "Script" });
    res.json({ ok: true, started: job.started, dry: job.dry, verify: job.verify });
  });

  router.get("/api/internal/rompslomp/link", async (req, res) => {
    if (!guard(req, res)) return;
    res.json({ running: running ? { started: running.started, dry: running.dry, id: running.id } : null, last: summary(last), runs: await runs().catch(() => []) });
  });

  if (daily) {
    // The slot a moment falls in, Amsterdam time: "2026-12-02 06", or "" before 06:00.
    const slotOf = (date) => {
      const [day, hour] = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam", dateStyle: "short", timeStyle: "short" }).format(date).split(" ");
      const h = [...DAILY_HOURS].reverse().find((x) => Number(hour.slice(0, 2)) >= x);
      return h == null ? "" : `${day} ${String(h).padStart(2, "0")}`;
    };
    let lastSlot = "";
    const tick = async () => {
      const slot = slotOf(new Date());
      if (!slot || slot === lastSlot || running) return;
      // A restart (any push) must not run a slot twice: the last daily run
      // that finished or is going counts; an interrupted one is run again.
      if (stored) {
        const [row] = await db.get(`rompslomp_link_runs?started_by=eq.${encodeURIComponent(DAILY_BY)}&status=in.(done,running)&select=started_at&order=started_at.desc&limit=1`).catch(() => [null]);
        if (row && slotOf(new Date(row.started_at)) === slot) { lastSlot = slot; return; }
      }
      lastSlot = slot;
      start({ dry: false, by: DAILY_BY });
    };
    const safe = () => tick().catch((err) => console.error("[rompslomp linking] daily:", err.message));
    setTimeout(safe, 5 * 60_000).unref?.();
    setInterval(safe, 15 * 60_000).unref?.();
  }

  return { start, last: () => last };
}
