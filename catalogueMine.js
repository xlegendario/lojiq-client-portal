/*
 * My products in order: active first, then by brand, then by model, then by
 * name - so a brand's models sit together and its products without a known
 * model come once, last within the brand, under "Other models" (Dario,
 * 10-12-2026).
 *
 * The model is read from the name (vendor/models.js), which the database
 * cannot do, so the whole catalogue is filtered and sorted here and only the
 * page shown gets its details. Pure, for the test.
 */
import { modelFor } from "./vendor/models.js";
import { normSku } from "./catalogueAdd.js";

const fold = (v) => String(v ?? "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

/*
 * The brand a product is grouped under: the store's own, else a brand the
 * store uses elsewhere that the name starts with ("Nike Dunk Low ..." without
 * a brand still goes under Nike). Capitalised, so "adidas" and "Adidas" meet.
 */
export function brandOf(row, known = []) {
  let brand = String(row.brand ?? "").trim();
  if (!brand) {
    const name = fold(row.name);
    brand = known.find((b) => name === fold(b) || name.startsWith(fold(b) + " ")) || "";
  }
  return brand ? brand.charAt(0).toUpperCase() + brand.slice(1) : "";
}

export function sortMine(rows, { search = "", status = null, ours = null, held = new Set() } = {}) {
  const term = fold(search);

  const picked = rows.filter((row) => {
    if (status && row.status !== status) return false;
    if (ours) {
      const has = held.has(normSku(row.sku));
      if ((ours === "yes") !== has) return false;
    }
    if (term && ![row.sku, row.name, row.brand].some((v) => fold(v).includes(term))) return false;
    return true;
  });

  // Longest first, so "New Balance" wins over a brand called "New".
  const known = [...new Set(rows.map((r) => String(r.brand ?? "").trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  const keyed = picked.map((row) => ({ row, brand: brandOf(row, known), model: modelFor(row.name) || "" }));

  keyed.sort((a, b) =>
    (b.row.status === "active") - (a.row.status === "active") ||
    (!a.brand) - (!b.brand) ||
    fold(a.brand).localeCompare(fold(b.brand)) ||
    (!a.model) - (!b.model) ||
    fold(a.model).localeCompare(fold(b.model)) ||
    fold(a.row.name).localeCompare(fold(b.row.name)) ||
    String(a.row.shopify_product_id).localeCompare(String(b.row.shopify_product_id))
  );

  return {
    total: keyed.length,
    active: keyed.filter((k) => k.row.status === "active").length,
    rows: keyed.map((k) => ({ ...k.row, brand_group: k.brand, model: k.model }))
  };
}
