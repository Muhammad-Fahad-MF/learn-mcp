-- 006_row_level_security.sql
-- Forced Row-Level Security (book lessons 19.8 and 19.9) on all 5 business tables,
-- plus a keyset-pagination index for `list_orders`.
--
-- Every table gets:
--   1. ENABLE ROW LEVEL SECURITY
--   2. FORCE ROW LEVEL SECURITY  (applies policies to table owners too)
--   3. One policy FOR ALL TO PUBLIC (not only `stockroom_connector`, so owner
--      scripts must also set `app.tenant_id` via `set_config(..., $1, true)`):
--        USING      (org_id = current_setting('app.tenant_id', true))
--        WITH CHECK (org_id = current_setting('app.tenant_id', true))
--
-- Failing closed:
--   `current_setting('app.tenant_id', true)` returns NULL when no company is set
--   in the transaction. `org_id = NULL` is UNKNOWN (false), so a query without a
--   tenant context sees 0 rows and every write is refused.

-- Composite index matching `list_orders` keyset sort: (order_date DESC, order_id DESC).
CREATE INDEX IF NOT EXISTS idx_orders_org_date_id
  ON public.orders (org_id, order_date DESC, order_id DESC);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['categories', 'customers', 'products', 'orders', 'order_items'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      $pol$
      CREATE POLICY tenant_isolation_%I
        ON public.%I
        AS PERMISSIVE
        FOR ALL
        TO PUBLIC
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true))
      $pol$,
      tbl,
      tbl
    );
  END LOOP;
END
$$;
