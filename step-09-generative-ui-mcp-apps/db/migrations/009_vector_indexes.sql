-- 009_vector_indexes.sql
-- Adds HNSW approximate nearest-neighbour indexes using cosine distance (`vector_cosine_ops`)
-- on `policy_passages.embedding` and `products.description_embedding`, plus a GIN full-text
-- index on `products` for hybrid code/keyword + meaning search.
--
-- Note on small tables (book lesson 19.14):
--   When a company has only tens or hundreds of passages, Postgres's planner intentionally
--   chooses a sequential scan because it is faster AND exact. Once the table grows into
--   thousands of passages, the HNSW index keeps cosine lookups sub-10 ms.

CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- Full-text search index supporting hybrid SKU/word lookup alongside semantic search.
CREATE INDEX IF NOT EXISTS idx_products_fts
  ON public.products
  USING gin (to_tsvector('english', product_id || ' ' || name || ' ' || description));
