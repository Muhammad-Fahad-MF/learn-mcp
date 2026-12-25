-- 0003_tenants.sql
-- Per-company isolation tier and database binding lookup in D1.
--
-- Lives in D1 alongside `organization` and `member` so `resolveTenant` can
-- resolve { orgId, userId, role, tier, dbBinding } in one D1 lookup BEFORE
-- opening any Postgres connection.
--
-- Companies with no row in `tenants` default to tier = 'shared' and
-- db_binding = 'HYPERDRIVE'. Enterprise companies are explicitly assigned
-- tier = 'enterprise' and db_binding = 'HYPERDRIVE_ENTERPRISE'.

create table if not exists "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "db_binding" text not null default 'HYPERDRIVE',
  "created_at" text not null default (datetime('now')),
  "updated_at" text not null default (datetime('now'))
);

create index if not exists "tenants_tier_idx" on "tenants" ("tier");
