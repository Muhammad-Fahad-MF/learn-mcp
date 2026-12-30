-- 010_company_playbooks.sql
-- Per-company sales playbook data (sales targets, product terms, sign-off steps)
-- stored in Neon Postgres with forced Row-Level Security and least-privilege grants
-- for `stockroom_connector`.
--
-- Applied identically to the shared database and every dedicated enterprise
-- database via `npm.cmd run db:migrate:all`.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_targets TEXT NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 500),
  product_terms TEXT NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 500),
  sign_off_steps TEXT NOT NULL DEFAULT '' CHECK (char_length(sign_off_steps) <= 500),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Least-privilege DML only (never TRUNCATE, REFERENCES, TRIGGER).
REVOKE ALL ON TABLE public.company_playbooks FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_playbooks TO stockroom_connector;

-- Revoke TRUNCATE from PUBLIC, connector, and the table owner + attach BEFORE TRUNCATE trigger.
DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.company_playbooks FROM PUBLIC, stockroom_connector, %I',
    current_user
  );
END
$$;

DROP TRIGGER IF EXISTS trg_forbid_truncate_company_playbooks ON public.company_playbooks;
CREATE TRIGGER trg_forbid_truncate_company_playbooks
  BEFORE TRUNCATE ON public.company_playbooks
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.forbid_business_table_truncate();

-- Forced Row-Level Security matching migrations 006/007/008 (fails closed when app.tenant_id is unset).
ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_company_playbooks ON public.company_playbooks;
CREATE POLICY tenant_isolation_company_playbooks
  ON public.company_playbooks
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
