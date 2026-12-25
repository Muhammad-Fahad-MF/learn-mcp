-- 007_company_settings.sql
-- Per-company settings stored in Neon Postgres with forced Row-Level Security
-- and least-privilege grants for `stockroom_connector`.
--
-- Applied identically to the shared database and every dedicated enterprise
-- database via `npm run db:migrate:all`.

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month SMALLINT NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 1000.00 CHECK (sales_threshold >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Least-privilege DML only (never TRUNCATE, REFERENCES, TRIGGER).
REVOKE ALL ON TABLE public.company_settings FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_settings TO stockroom_connector;

-- Revoke TRUNCATE from PUBLIC, connector, and the table owner + attach BEFORE TRUNCATE trigger.
DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.company_settings FROM PUBLIC, stockroom_connector, %I',
    current_user
  );
END
$$;

DROP TRIGGER IF EXISTS trg_forbid_truncate_company_settings ON public.company_settings;
CREATE TRIGGER trg_forbid_truncate_company_settings
  BEFORE TRUNCATE ON public.company_settings
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.forbid_business_table_truncate();

-- Forced Row-Level Security matching migrations 006 (fails closed when app.tenant_id is unset).
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_company_settings ON public.company_settings;
CREATE POLICY tenant_isolation_company_settings
  ON public.company_settings
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
