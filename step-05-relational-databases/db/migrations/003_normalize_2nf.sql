-- 003_normalize_2nf.sql
-- Second Normal Form (2NF):
--   Rule: already in 1NF, and in a table with a composite primary key
--   (order_id, product_id), every non-key column must depend on the WHOLE key,
--   not on only part of it.
--
-- Partial dependencies in staging.sales_1nf:
--   - Depend only on order_id:   order_date, order_status, customer_id,
--                                customer_name, customer_email, customer_city
--   - Depend only on product_id: product_name, category_name, category_description
--   - Depend on BOTH (order_id, product_id): quantity and unit_price (price at
--                                the time of that specific sale)
--
-- This migration splits staging.sales_1nf into staging.orders_2nf,
-- staging.products_2nf and staging.order_items_2nf. Note that transitive
-- dependencies (customer_* via customer_id, category_description via
-- category_name) still remain here and are removed in 004_normalize_3nf.sql.

CREATE TABLE staging.orders_2nf (
  order_id TEXT PRIMARY KEY,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL
);

CREATE TABLE staging.products_2nf (
  product_id TEXT PRIMARY KEY,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_description TEXT NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0)
);

CREATE TABLE staging.order_items_2nf (
  order_id TEXT NOT NULL REFERENCES staging.orders_2nf (order_id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES staging.products_2nf (product_id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (order_id, product_id)
);

-- 1. Move order-level facts (49 distinct orders).
INSERT INTO staging.orders_2nf (
  order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (order_id)
  order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY order_id, product_id;

-- 2. Move product-level facts (12 distinct products), taking each product's
--    most recent unit_price as its current catalog_price (PROD-01 -> 159.00).
INSERT INTO staging.products_2nf (
  product_id, product_name, category_name, category_description, catalog_price
)
SELECT DISTINCT ON (product_id)
  product_id, product_name, category_name, category_description, unit_price
FROM staging.sales_1nf
ORDER BY product_id, order_date DESC, order_id DESC;

-- 3. Move line-item facts (69 rows), keeping unit_price as a copy on purpose
--    so historical H1 orders preserve 149.00 for PROD-01 even after the H2 raise.
INSERT INTO staging.order_items_2nf (order_id, product_id, quantity, unit_price)
SELECT order_id, product_id, quantity, unit_price
FROM staging.sales_1nf;
