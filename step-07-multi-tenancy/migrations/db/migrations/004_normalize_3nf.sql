-- 004_normalize_3nf.sql
-- Third Normal Form (3NF) + Multi-Tenant Composite Keys (book lesson 19.7):
--   Rule: already in 2NF, and no non-key column depends on another non-key
--   column (no transitive dependencies). Each fact lives once in the table
--   whose key it describes.
--
-- Transitive dependencies removed from 2NF:
--   - In staging.orders_2nf:   order_id -> customer_id -> (customer_name, customer_email, customer_city)
--                              Extracting public.customers resolves CUST-01's split city
--                              (keeping her latest city, 'Islamabad', in one place).
--   - In staging.products_2nf: product_id -> category_name -> category_description
--                              Extracting public.categories stores each category once.
--
-- Copy kept on purpose:
--   - public.order_items.unit_price stays on each order line (deliberately
--     denormalized from products.catalog_price) because the sale price at order
--     time must never retroactively change when catalog_price changes later.
--
-- Multi-tenancy (book lesson 19.7):
--   - Every table includes org_id TEXT NOT NULL in its PRIMARY KEY and in every
--     FOREIGN KEY, making it impossible at the database level for one company's
--     order or line item to reference another company's customer or product.
--   - Sample data is loaded into org_id = 'demo'.

CREATE TABLE public.customers (
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  customer_id TEXT NOT NULL CHECK (length(trim(customer_id)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email TEXT NOT NULL CHECK (position('@' IN email) > 1),
  city TEXT NOT NULL CHECK (length(trim(city)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.categories (
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  category_id TEXT NOT NULL CHECK (length(trim(category_id)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description TEXT NOT NULL CHECK (length(trim(description)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  product_id TEXT NOT NULL CHECK (length(trim(product_id)) > 0),
  category_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
    ON DELETE RESTRICT
);

CREATE TABLE public.orders (
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  order_id TEXT NOT NULL CHECK (length(trim(order_id)) > 0),
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'shipped', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
    ON DELETE RESTRICT
);

CREATE TABLE public.order_items (
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  -- Copy kept on purpose: records the exact sale price when the order was placed.
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE RESTRICT,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON DELETE RESTRICT
);

-- Tenant-leading indexes for Step 5 analytical queries and Step 6 pagination.
CREATE INDEX idx_orders_org_date ON public.orders (org_id, order_date);
CREATE INDEX idx_orders_org_customer ON public.orders (org_id, customer_id);
CREATE INDEX idx_products_org_category ON public.products (org_id, category_id);
CREATE INDEX idx_order_items_org_product ON public.order_items (org_id, product_id);

-- 1. Load 4 distinct categories into the 'demo' company with deterministic IDs.
INSERT INTO public.categories (org_id, category_id, name, description)
SELECT
  'demo' AS org_id,
  'CAT-' || LPAD(ROW_NUMBER() OVER (ORDER BY category_name)::TEXT, 2, '0') AS category_id,
  category_name AS name,
  category_description AS description
FROM (
  SELECT DISTINCT category_name, category_description
  FROM staging.products_2nf
) AS distinct_cats;

-- 2. Load 10 distinct customers into 'demo', taking each customer's most recent
--    city (resolving CUST-01 Ayesha Khan -> 'Islamabad' as her current city).
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (customer_id)
  'demo' AS org_id,
  customer_id,
  customer_name AS name,
  customer_email AS email,
  customer_city AS city
FROM staging.orders_2nf
ORDER BY customer_id, order_date DESC, order_id DESC;

-- 3. Load 12 products into 'demo', linked to public.categories via (org_id, category_id).
INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
SELECT
  'demo' AS org_id,
  p.product_id,
  c.category_id,
  p.product_name AS name,
  p.catalog_price
FROM staging.products_2nf AS p
JOIN public.categories AS c
  ON c.org_id = 'demo'
 AND c.name = p.category_name;

-- 4. Load 49 orders into 'demo', linked to public.customers via (org_id, customer_id).
INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
SELECT
  'demo' AS org_id,
  order_id,
  customer_id,
  order_date,
  order_status AS status
FROM staging.orders_2nf;

-- 5. Load 69 order items into 'demo', preserving each line's historical unit_price.
INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  'demo' AS org_id,
  order_id,
  product_id,
  quantity,
  unit_price
FROM staging.order_items_2nf;
