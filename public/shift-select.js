// public/shift-select.js
//
// Shift-click to tick a range (30-11-2026). Click one box, hold Shift and
// click another: every box of the same kind in between takes the state of the
// one just clicked, as in a mail client.
//
// Works on any page that loads it, without knowing the page: "the same kind"
// means the same name, the same data-* attributes and the same id pattern, so
// a seller's header box never gets swept up with the unit rows under it. Each
// box changed this way gets a normal "change" event, so the page's own
// bookkeeping (selection totals, "select all" boxes) follows as if each was
// clicked. Boxes that save something the moment they are ticked opt out with
// data-no-range; a range there would write many records without a second look.
(() => {
  if (window.__shiftSelect) return;
  window.__shiftSelect = true;

  let last = null; // { el, signature, describe }

  const isBox = (el) => el instanceof HTMLInputElement && el.type === "checkbox";
  const excluded = (el) => el.disabled || el.closest("[data-no-range]");

  function signature(el) {
    const data = [...el.attributes].map((a) => a.name).filter((n) => n.startsWith("data-")).sort().join(",");
    const idPattern = el.id ? el.id.replace(/\d+/g, "#") : "";
    return [el.name || "", data, idPattern].join("|");
  }

  // Enough to find the same box again if the page redrew its rows.
  function selectorFor(el) {
    const parts = [];
    for (const a of el.attributes) {
      if (a.name === "id" || a.name === "name" || a.name === "value" || a.name.startsWith("data-")) {
        parts.push(`[${a.name}="${CSS.escape(a.value)}"]`);
      }
    }
    const selector = parts.length ? `input[type="checkbox"]${parts.join("")}` : "";
    // Only when it points at this one box; otherwise keep the element itself.
    return selector && document.querySelectorAll(selector).length === 1 ? selector : "";
  }

  const visible = (el) => el.offsetParent !== null || el.getClientRects().length > 0;

  function candidates(sig, scope) {
    return [...scope.querySelectorAll('input[type="checkbox"]')].filter((el) => !excluded(el) && visible(el) && signature(el) === sig);
  }

  document.addEventListener("click", (event) => {
    const el = event.target;
    if (!isBox(el) || excluded(el)) return;

    const sig = signature(el);

    if (event.shiftKey && last && last.signature === sig) {
      const anchor = last.el.isConnected ? last.el : (last.selector && document.querySelector(last.selector));
      if (anchor && anchor !== el) {
        // Same table (or list) as the anchor; otherwise the whole page.
        const scope = el.closest("table") === anchor.closest("table") && el.closest("table") ? el.closest("table") : document;
        const list = candidates(sig, scope);
        const a = list.indexOf(anchor);
        const b = list.indexOf(el);

        if (a !== -1 && b !== -1) {
          const want = el.checked; // the browser already toggled the clicked one
          const [from, to] = a < b ? [a, b] : [b, a];
          const targets = list.slice(from, to + 1).filter((box) => box !== el && box.checked !== want).map((box) => selectorFor(box) || box);

          // After the clicked box's own change event has been handled, so
          // the page sees that one first and the rest follow.
          setTimeout(() => {
            for (const target of targets) {
              // Re-find it: a change handler may have redrawn the rows.
              const box = typeof target === "string" ? document.querySelector(target) : target;
              if (!box || box.checked === want) continue;
              box.checked = want;
              box.dispatchEvent(new Event("input", { bubbles: true }));
              box.dispatchEvent(new Event("change", { bubbles: true }));
            }
          }, 0);
        }
      }
      // Shift-click also selects page text; that is never wanted here.
      window.getSelection?.()?.removeAllRanges();
    }

    last = { el, signature: sig, selector: selectorFor(el) };
  }, true);
})();
