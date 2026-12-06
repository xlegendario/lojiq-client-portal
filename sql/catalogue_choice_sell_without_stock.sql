-- Product Catalog > Add products: "Sizes without stock" per added product.
--
--   null   like the store's own products (the push reads their majority)
--   true   sizes without a pair can be ordered; we source them
--   false  sold out until we hold a pair
--
-- Read by the consignment push in shopify-active-product-sync when it makes
-- the page. Additive; existing rows stay null, which is what they do today.
alter table public.store_catalogue_choices
  add column if not exists sell_without_stock boolean;
