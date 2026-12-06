-- Product Catalog > Add products (catalogueAdd.js).
--
-- Everything we hold, one row per style, with per size the cheapest pair that
-- ships in 48h and the cheapest that takes 3-5 business days:
--   { s: size, f: ships in 48h?, n: pairs, a: ask, v: VAT type }
-- "48h" is lead_time_days empty or at most 2, the same rule as the push.
-- Cheapest is compared the way the push compares (a VAT0 ask times 1.21).
--
-- Read-only and the same for every store; the portal keeps a copy for ten
-- minutes. About 1.5 s for 8,300 styles (06-12-2026).

create or replace function public.catalogue_stock_summary()
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $function$
  with inv as (
    select upper(regexp_replace(coalesce(sku, ''), '\s', '', 'g')) as sku,
           btrim(size) as size,
           (lead_time_days is null or lead_time_days <= 2) as fast,
           quantity,
           selling_price_suggested as ask,
           upper(replace(coalesce(vat_type, ''), ' ', '')) as vat,
           product_name, brand, image_url
    from consignment_inventory
    where quantity > 0 and selling_price_suggested > 0
  ),
  best as (
    select distinct on (sku, size, fast) sku, size, fast, ask, vat
    from inv
    order by sku, size, fast, case when vat = 'VAT0' then ask * 1.21 else ask end
  ),
  pairs as (
    select sku, size, fast, sum(quantity) as n from inv group by 1, 2, 3
  ),
  per_size as (
    select b.sku, jsonb_build_object('s', b.size, 'f', b.fast, 'n', p.n, 'a', b.ask, 'v', b.vat) as j
    from best b join pairs p using (sku, size, fast)
  ),
  meta as (
    select sku, min(product_name) as name, min(brand) as brand, min(nullif(image_url, '')) as picture
    from inv group by 1
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'sku', m.sku, 'name', m.name, 'brand', m.brand, 'picture', m.picture,
           'first_seen', f.first_seen_at, 'sizes', s.sizes)), '[]'::jsonb)
  from meta m
  join (select sku, jsonb_agg(j) as sizes from per_size group by 1) s using (sku)
  left join consignment_sku_first_seen f using (sku)
  where m.sku <> '';
$function$;

revoke all on function public.catalogue_stock_summary() from public, anon, authenticated;
grant execute on function public.catalogue_stock_summary() to service_role;
