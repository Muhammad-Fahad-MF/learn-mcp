-- 002_normalize_1nf.sql
-- First Normal Form (1NF):
--   Rule: every cell holds a single atomic value (no repeating groups or
--   comma-separated lists), and every row has a primary key.
--
-- Columns in staging.flat_sales that break 1NF:
--   product_id, product_name, category_name, category_description (and the
--   bundled unit_price) on the 4 multi-product rows (ORD-2025-007, ORD-2025-019,
--   ORD-2025-031, ORD-2025-041).
--
-- This migration creates staging.sales_1nf keyed by (order_id, product_id) and
-- splits the 4 bundled rows into atomic order-line rows (64 -> 69 rows),
-- preserving exact order totals while leaving staging.flat_sales intact for
-- design comparison in Prompt 6.

CREATE TABLE staging.sales_1nf (
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL CHECK (product_id NOT LIKE '%,%'),
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL CHECK (category_name NOT LIKE '%,%'),
  category_description TEXT NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, product_id)
);

-- 1. Copy the 60 already-atomic single-product rows as-is.
INSERT INTO staging.sales_1nf (
  order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name, category_description,
  unit_price, quantity
)
SELECT
  order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name, category_description,
  unit_price, quantity
FROM staging.flat_sales
WHERE product_id NOT LIKE '%,%';

-- 2. Split the 4 multi-product rows into 9 atomic rows (total: 69 rows),
--    resolving each product's historical unit_price as of f.order_date and
--    each category's canonical description.
INSERT INTO staging.sales_1nf (
  order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name, category_description,
  unit_price, quantity
)
SELECT
  f.order_id,
  f.order_date,
  f.order_status,
  f.customer_id,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  TRIM(u.prod_id) AS product_id,
  TRIM(u.prod_name) AS product_name,
  TRIM(u.cat_name) AS category_name,
  cat.category_description,
  price.unit_price,
  f.quantity
FROM staging.flat_sales AS f
CROSS JOIN LATERAL UNNEST(
  string_to_array(f.product_id, ', '),
  string_to_array(f.product_name, ', '),
  string_to_array(f.category_name, ', ')
) AS u(prod_id, prod_name, cat_name)
CROSS JOIN LATERAL (
  SELECT s.unit_price
  FROM staging.flat_sales AS s
  WHERE s.product_id = TRIM(u.prod_id)
    AND s.order_date <= f.order_date
  ORDER BY s.order_date DESC, s.row_id DESC
  LIMIT 1
) AS price
CROSS JOIN LATERAL (
  SELECT s.category_description
  FROM staging.flat_sales AS s
  WHERE s.category_name = TRIM(u.cat_name)
    AND s.product_id NOT LIKE '%,%'
  LIMIT 1
) AS cat
WHERE f.product_id LIKE '%,%';
