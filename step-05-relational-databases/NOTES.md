Live MCP URL: `https://learn-mcp-step-05.imperial-king.workers.dev/mcp`

# Step 05 Notes: Relational Databases and Normal Forms with Neon

## 1. Starting Point: The Unnormalized Spreadsheet (`staging.flat_sales`)

Migration [`db/migrations/001_staging_flat_sales.sql`](./db/migrations/001_staging_flat_sales.sql) loads a full year of Stockroom B2B sales (January–December 2025): **64 rows** across **49 orders** (`$20,378.00` gross line total), repeating customer details (`customer_name`, `customer_email`, `customer_city`) and product/category details (`product_name`, `category_name`, `category_description`, `unit_price`) on every row.

Because every entity is crammed into one flat table, it exhibits three classic anomalies:

- **Update anomaly:** `CUST-01` (Ayesha Khan) relocated mid-year; her Jan–Jun orders still say `Lahore` while her Jul–Dec orders say `Islamabad`. Updating a single order row for `CUST-02` (Bilal Ahmed) leaves his other 6 rows showing `Karachi` while 2 rows show `Peshawar`.
- **Insert anomaly:** Trying to insert a new catalog product (`PROD-13`, Digital Warehouse Scale) before anyone orders it fails with `null value in column "order_id" of relation "flat_sales" violates not-null constraint`. You cannot store a product or customer without inventing a fake order.
- **Delete anomaly:** `CUST-10` (Tariq Mahmood) and `PROD-12` (RFID Handheld Reader) appear only on cancelled order `ORD-2025-048`. Deleting that single order drops both `CUST-10` and `PROD-12` from `1` row to `0` rows, erasing all record of both the customer and the product.

---

## 2. Normalization Walkthrough (1NF → 2NF → 3NF)

### First Normal Form (1NF) — [`002_normalize_1nf.sql`](./db/migrations/002_normalize_1nf.sql)

- **Rule:** Every cell holds one atomic value (no comma-separated lists or repeating groups), and every row is uniquely identified by a primary key.
- **Exact columns that break 1NF:** `product_id`, `product_name`, `category_name`, `category_description`, and the bundled `unit_price` on four multi-product rows:
  - `ORD-2025-007` (`PROD-01, PROD-04`)
  - `ORD-2025-019` (`PROD-02, PROD-04, PROD-06`)
  - `ORD-2025-031` (`PROD-10, PROD-11`)
  - `ORD-2025-041` (`PROD-07, PROD-08`)
- **What `002_normalize_1nf.sql` does:** Creates `staging.sales_1nf` with `PRIMARY KEY (order_id, product_id)` and `CHECK (product_id NOT LIKE '%,%')`. Copies the 60 atomic rows as-is and unnests the 4 bundled rows into 9 atomic rows (**64 → 69 rows**), looking up each product's historical price as of `order_date`. Gross revenue stays exactly **`$20,378.00`**.

### Second Normal Form (2NF) — [`003_normalize_2nf.sql`](./db/migrations/003_normalize_2nf.sql)

- **Rule:** Already in 1NF, and when the primary key is composite (`(order_id, product_id)`), every non-key column must depend on the **entire** key, not only part of it.
- **Exact columns that break 2NF (partial dependencies):**
  - Depend only on `order_id`: `order_date`, `order_status`, `customer_id`, `customer_name`, `customer_email`, `customer_city`.
  - Depend only on `product_id`: `product_name`, `category_name`, `category_description` (and current catalog price).
  - Depend on the **whole** key `(order_id, product_id)`: `quantity` and sale-time `unit_price`.
- **What `003_normalize_2nf.sql` does:** Splits `staging.sales_1nf` into `staging.orders_2nf` (`49` rows), `staging.products_2nf` (`12` rows, with each product's latest price as `catalog_price`), and `staging.order_items_2nf` (`69` rows, preserving historical `unit_price`).

### Third Normal Form (3NF) + Multi-Tenancy — [`004_normalize_3nf.sql`](./db/migrations/004_normalize_3nf.sql)

- **Rule:** Already in 2NF, and no non-key column may depend on another non-key column (no transitive dependencies). Each fact lives once in the table whose key it describes.
- **Exact columns that break 3NF (transitive dependencies):**
  - In `staging.orders_2nf`: `order_id → customer_id → (customer_name, customer_email, customer_city)`. Storing customer details on every order is why `CUST-01` still had two cities in 2NF.
  - In `staging.products_2nf`: `product_id → category_name → category_description`. Storing `category_description` on every product duplicates the same description across every product in that category.
- **What `004_normalize_3nf.sql` does:** Creates the five production tables in `public` — `customers` (`10` rows), `categories` (`4` rows), `products` (`12` rows), `orders` (`49` rows), and `order_items` (`69` rows) — loaded into `org_id = 'demo'`. `CUST-01` (Ayesha Khan) now has one row with her latest city (`Islamabad`), and total revenue across `public.order_items` remains **`$20,378.00`** (`$19,673.00` excluding cancelled orders).

---

## 3. The Copy Kept on Purpose: `order_items.unit_price`

`public.order_items` intentionally keeps `unit_price` alongside `public.products.catalog_price`:

- `products.catalog_price` is a product's **current** catalog price (`PROD-01` Heavy-Duty Barcode Scanner is `$159.00`).
- `order_items.unit_price` is a **historical fact about the sale** at the moment the order was placed (`PROD-01` was `$149.00` on Jan–Jun 2025 orders and `$159.00` on Jul–Dec 2025 orders).

If invoices read the price from `products.catalog_price`, raising a catalog price would silently rewrite past invoices and historical revenue reports. Keeping `unit_price` on each order line is a deliberate, principled exception to strict 3NF.

---

## 4. Multi-Tenant Keys and Constraints (Book Lesson 19.7)

Every table in `public` carries `org_id TEXT NOT NULL` as the **leading column of its primary key and every foreign key**:

- `customers`: `PRIMARY KEY (org_id, customer_id)`, `UNIQUE (org_id, email)`
- `categories`: `PRIMARY KEY (org_id, category_id)`, `UNIQUE (org_id, name)`
- `products`: `PRIMARY KEY (org_id, product_id)`, `UNIQUE (org_id, name)`, `FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id) ON DELETE RESTRICT`
- `orders`: `PRIMARY KEY (org_id, order_id)`, `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id) ON DELETE RESTRICT`
- `order_items`: `PRIMARY KEY (org_id, order_id, product_id)`, `FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE RESTRICT`, `FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id) ON DELETE RESTRICT`

Why this matters:
- **No cross-tenant pointers:** Postgres itself rejects an order in `org_id = 'org-other'` referencing a `customer_id` that belongs to `'demo'`.
- **Per-company uniqueness:** Two different companies can each have a customer with the same email address, while one company cannot create duplicate customer emails.
- **Data integrity in the schema:** `NOT NULL`, `CHECK (quantity > 0)`, `CHECK (unit_price >= 0)`, `CHECK (catalog_price >= 0)`, `CHECK (status IN ('pending', 'completed', 'shipped', 'cancelled'))`, and `ON DELETE RESTRICT` protect the data from every writer, not only the MCP tools.

---

## 5. Entity-Relationship Diagram (3NF Schema)

```mermaid
erDiagram
    CATEGORIES {
        text org_id PK
        text category_id PK
        text name UK "NOT NULL, UNIQUE(org_id, name)"
        text description "NOT NULL"
    }

    PRODUCTS {
        text org_id PK, FK
        text product_id PK
        text category_id FK "REFERENCES categories(org_id, category_id)"
        text name UK "NOT NULL, UNIQUE(org_id, name)"
        numeric catalog_price "NOT NULL, CHECK >= 0"
    }

    CUSTOMERS {
        text org_id PK
        text customer_id PK
        text name "NOT NULL"
        text email UK "NOT NULL, UNIQUE(org_id, email)"
        text city "NOT NULL"
        timestamptz created_at "NOT NULL"
    }

    ORDERS {
        text org_id PK, FK
        text order_id PK
        text customer_id FK "REFERENCES customers(org_id, customer_id)"
        date order_date "NOT NULL"
        text status "pending | completed | shipped | cancelled"
        timestamptz created_at "NOT NULL"
    }

    ORDER_ITEMS {
        text org_id PK, FK
        text order_id PK, FK "REFERENCES orders(org_id, order_id)"
        text product_id PK, FK "REFERENCES products(org_id, product_id)"
        int quantity "NOT NULL, CHECK > 0"
        numeric unit_price "NOT NULL, CHECK >= 0 (copy on purpose)"
    }

    CATEGORIES ||--o{ PRODUCTS : "classifies (org_id, category_id)"
    CUSTOMERS ||--o{ ORDERS : "places (org_id, customer_id)"
    ORDERS ||--|{ ORDER_ITEMS : "contains (org_id, order_id)"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold in (org_id, product_id)"
```

---

## 6. Seeding Your Own Company

The migrations load sample data into `org_id = 'demo'`. To copy it into your own signed-in company (idempotently, inside a transaction):

1. Find your company's `id` in D1:
   ```powershell
   .\node_modules\.bin\wrangler.cmd d1 execute learn-mcp-step-05-auth --local --command "SELECT id, name FROM organization"
   ```
   *(Use `--remote` after signing in to the deployed Worker.)*
2. Run the seed script:
   ```powershell
   npm.cmd run db:seed -- <your-org-id>
   ```

---

## 7. How to run, test and deploy

- `npm install` — install dependencies
- Copy `.dev.vars.example` to `.dev.vars` and fill in `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `DATABASE_URL` (your Neon `dev` branch), and `TEST_DATABASE_URL` (local Postgres for disposable test DBs)
- `.\node_modules\.bin\wrangler.cmd d1 migrations apply learn-mcp-step-05-auth --local` — apply D1 auth and SSO migrations locally
- `npm run db:migrate` — apply the numbered SQL migrations in `db/migrations/` (`001`–`004`) to Postgres (loads demo data into `org_id = 'demo'`)
- `npm run db:seed -- <your-org-id>` — copy demo sales data into your signed-in company idempotently
- `npm run dev` — start local Worker at `http://localhost:8787/mcp`
- `npm run typecheck` — run `wrangler types && tsc`
- `npm test` — run Vitest suite (46 tests across 6 files: real local Postgres `db` project + Cloudflare Workers `worker` project)
- `.\node_modules\.bin\wrangler.cmd d1 migrations apply learn-mcp-step-05-auth --remote` — apply D1 auth and SSO migrations to production
- `set DATABASE_URL=<step-05-neon-url>` then `npm run db:migrate` — apply SQL migrations to the dedicated `step-05` Neon branch
- `.\node_modules\.bin\wrangler.cmd secret put DATABASE_URL` — set the production Neon connection string (`step-05` branch)
- `.\node_modules\.bin\wrangler.cmd secret put BETTER_AUTH_SECRET` — set the production signing secret
- `npm run deploy` — deploy `learn-mcp-step-05` to Cloudflare Workers

---

## Practice Questions

Practice: 1 C, 2 A, 3 B (Wrong), 4 B, 5 A, 6 C, 7 B, 8 D, 9 B (Wrong), 10 C, 11 D, 12 C, 13 B, 14 B, 15 C

Score: 13/15. 

## Reflection
- What I learned: I learned about data Normalization and how to design good schemas while keep multi tenancy in check.
- What was hard and how I got past it: SQL Queries were hard, but I learned them and understood each query by Agent.
- What I will learn next on your own: I will learn row level security on my own.