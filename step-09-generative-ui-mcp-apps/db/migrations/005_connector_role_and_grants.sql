-- 005_connector_role_and_grants.sql
-- Least-privilege runtime role (`stockroom_connector`) and Lesson 19.10 hardening:
--   - Created in SQL (never via the Neon Console/API, which adds the role to
--     `neon_superuser` and grants `BYPASSRLS`, silently skipping every RLS policy).
--   - Granted SELECT, INSERT, UPDATE, DELETE on only the 5 business tables in `public`
--     (plus read-only SELECT on `staging.flat_sales` for `compare_designs`).
--   - Cannot run DDL (no CREATE on schemas, no ownership, no `schema_migrations` access).
--   - Cannot reach any SECURITY DEFINER function, non-security_invoker view, or
--     materialized view.
--   - Neither `stockroom_connector` nor the owner role may TRUNCATE any business table
--     (PostgreSQL does not apply row-level security policies to TRUNCATE).

DO $$
DECLARE
  v_bypass BOOLEAN;
  v_super BOOLEAN;
  v_canlogin BOOLEAN;
  v_createdb BOOLEAN;
  v_createrole BOOLEAN;
BEGIN
  -- Serialize cluster-wide role initialization across parallel database migrations
  -- (e.g. parallel Vitest databases) so concurrent CREATE/ALTER ROLE never collide.
  PERFORM pg_advisory_xact_lock(hashtext('stockroom_connector_role_init'));

  -- Standard SQL CREATE ROLE defaults to NOBYPASSRLS, NOSUPERUSER, NOREPLICATION.
  -- Avoid passing NOSUPERUSER/NOBYPASSRLS explicitly so non-superuser Neon owners
  -- (`neondb_owner`, member of `neon_superuser`) can run this migration cleanly.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    BEGIN
      CREATE ROLE stockroom_connector LOGIN NOCREATEDB NOCREATEROLE;
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END IF;

  -- Fail fast if the role was pre-created in the Neon Console with elevated attributes.
  SELECT rolbypassrls, rolsuper, rolcanlogin, rolcreatedb, rolcreaterole
    INTO v_bypass, v_super, v_canlogin, v_createdb, v_createrole
    FROM pg_roles
   WHERE rolname = 'stockroom_connector';

  IF v_bypass OR v_super OR v_createdb OR v_createrole OR NOT v_canlogin THEN
    RAISE EXCEPTION
      'stockroom_connector must be a least-privilege LOGIN role (rolbypassrls=%, rolsuper=%, rolcanlogin=%, rolcreatedb=%, rolcreaterole=%)',
      v_bypass, v_super, v_canlogin, v_createdb, v_createrole;
  END IF;
END
$$;

-- Lock down schema-level creation and default function execution.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM stockroom_connector;
GRANT USAGE ON SCHEMA public TO stockroom_connector;

REVOKE ALL ON SCHEMA staging FROM PUBLIC;
REVOKE ALL ON SCHEMA staging FROM stockroom_connector;
GRANT USAGE ON SCHEMA staging TO stockroom_connector;

-- Prevent future functions/views/tables in public or staging from being exposed by default.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_connector;

-- Grant only row-level DML (never TRUNCATE, REFERENCES, TRIGGER) on the 5 business tables.
REVOKE ALL ON TABLE
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items
FROM PUBLIC, stockroom_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items
TO stockroom_connector;

-- Keep migration bookkeeping private to the owner/migration role.
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_connector;

-- Read-only access to the unnormalized demo fixture for compare_designs.
REVOKE ALL ON TABLE staging.flat_sales FROM PUBLIC, stockroom_connector;
GRANT SELECT ON TABLE staging.flat_sales TO stockroom_connector;

-- Revoke TRUNCATE on every business table from PUBLIC, connector, AND the table owner.
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['categories', 'customers', 'products', 'orders', 'order_items'] LOOP
    EXECUTE format(
      'REVOKE TRUNCATE ON TABLE public.%I FROM PUBLIC, stockroom_connector, %I',
      tbl,
      current_user
    );
  END LOOP;
END
$$;

-- Defense in depth: BEFORE TRUNCATE trigger (SECURITY INVOKER — never SECURITY DEFINER)
-- blocks TRUNCATE on every business table for all roles, including owners/superusers.
CREATE OR REPLACE FUNCTION public.forbid_business_table_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  RAISE EXCEPTION
    'TRUNCATE is forbidden on multi-tenant business table %.% (RLS does not apply to TRUNCATE)',
    TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.forbid_business_table_truncate() FROM PUBLIC, stockroom_connector;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['categories', 'customers', 'products', 'orders', 'order_items'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_forbid_truncate_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_forbid_truncate_%I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_business_table_truncate()',
      tbl,
      tbl
    );
  END LOOP;
END
$$;
