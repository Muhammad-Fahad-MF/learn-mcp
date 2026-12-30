-- 008_pgvector_and_policies.sql
-- Enables pgvector and adds tenant-scoped semantic retrieval tables:
--   - public.policy_documents (org_id, document_id)
--   - public.policy_passages  (org_id, document_id, line, content, embedding vector(1024))
-- Also adds plain-sentence `description` and `description_embedding vector(1024)` to
-- `public.products` and populates the 12 sample products for `org_id = 'demo'`.
--
-- Security invariants (matching migrations 005, 006, and 007):
--   - Every table includes `org_id` in its PRIMARY KEY and FOREIGN KEYs.
--   - `stockroom_connector` receives SELECT, INSERT, UPDATE, DELETE only (never TRUNCATE/DDL).
--   - TRUNCATE is revoked from PUBLIC, stockroom_connector, and the owner, backed by
--     the BEFORE TRUNCATE trigger from migration 005.
--   - ENABLE + FORCE ROW LEVEL SECURITY with USING and WITH CHECK policies failing closed
--     whenever `app.tenant_id` is unset.

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Policy documents metadata table (one row per company document).
CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- 2. Policy passages table (one passage per rule, carrying exact 1-based source line number
--    and its 1,024-dimension @cf/baai/bge-m3 embedding vector).
CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
  line INTEGER NOT NULL CHECK (line >= 1),
  content TEXT NOT NULL CHECK (length(trim(content)) > 0),
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- 3. Add product description + 1,024-dimension description_embedding to public.products.
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Populate one plain, realistic sentence per sample product for `org_id = 'demo'`.
-- Because FORCE ROW LEVEL SECURITY applies to table owners too, set `app.tenant_id`
-- strictly for this transaction step and clear it immediately afterwards.
DO $$
BEGIN
  PERFORM set_config('app.tenant_id', 'demo', true);

  UPDATE public.products
  SET description = CASE product_id
    WHEN 'PROD-01' THEN 'Rugged handheld 1D and 2D wireless barcode scanner built for fast warehouse receiving, pallet tracking, and point-of-sale checkout.'
    WHEN 'PROD-02' THEN 'High-speed direct thermal desktop printer for shipping labels, inventory barcodes, and compliance stickers without ink cartridges.'
    WHEN 'PROD-03' THEN 'Space-saving thermal POS receipt printer with automatic paper cutter for retail counters and delivery desks.'
    WHEN 'PROD-04' THEN 'Ten-roll pack of smudge-resistant adhesive thermal shipping labels sized for parcels, cartons, and warehouse shelf tags.'
    WHEN 'PROD-05' THEN 'Bulk case of fifty BPA-free thermal receipt paper rolls compatible with standard retail point-of-sale terminals.'
    WHEN 'PROD-06' THEN 'Six-pack of general-purpose wax thermal transfer ribbons for crisp, durable printing on paper shipping and pallet labels.'
    WHEN 'PROD-07' THEN 'Five-tier heavy-gauge steel warehouse shelving rack rated for bulk pallet cartons, stockrooms, and back-office inventory storage.'
    WHEN 'PROD-08' THEN 'Twelve-pack of open-front stackable plastic parts bins for organizing fasteners, spare components, and small retail SKUs on racks.'
    WHEN 'PROD-09' THEN 'Four-pack of insulated heavy-duty polypropylene pallet totes with tight-sealing lids designed for cold-storage transport and keeping vaccines, medicines, and perishable food chilled in transit.'
    WHEN 'PROD-10' THEN 'Bundle of fifty double-wall corrugated cardboard shipping boxes engineered to protect fragile wholesale orders during freight transit.'
    WHEN 'PROD-11' THEN 'Thirty-six-roll carton of high-tack acrylic industrial packing tape for sealing heavy shipping boxes in cold or warm warehouses.'
    WHEN 'PROD-12' THEN 'Long-range UHF RFID handheld inventory reader for rapid cycle counting of tagged pallets and stockroom cages without line of sight.'
    ELSE description
  END
  WHERE org_id = 'demo'
    AND description = '';

  PERFORM set_config('app.tenant_id', '', true);
END
$$;

-- 4. Least-privilege grants + TRUNCATE prohibition + Forced RLS on the new tables.
REVOKE ALL ON TABLE public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.policy_documents, public.policy_passages TO stockroom_connector;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['policy_documents', 'policy_passages'] LOOP
    EXECUTE format(
      'REVOKE TRUNCATE ON TABLE public.%I FROM PUBLIC, stockroom_connector, %I',
      tbl,
      current_user
    );

    EXECUTE format('DROP TRIGGER IF EXISTS trg_forbid_truncate_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_forbid_truncate_%I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_business_table_truncate()',
      tbl,
      tbl
    );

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
