import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseDotVars, runMigrations, type MigrationResult } from "./migrate.ts";

export interface TenantDatabaseTarget {
  name: string;
  connectionString: string;
}

export interface MultiDbMigrationEntry {
  name: string;
  database: string;
  applied: string[];
  skipped: string[];
}

/** Format only username + host + database name for logs — never print passwords. */
export function describeSafeTarget(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    const dbName = parsed.pathname.replace(/^\//, "") || "(default)";
    return `${parsed.host}/${dbName}`;
  } catch {
    return "(invalid-url)";
  }
}

function describeSafeRole(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    return parsed.username || "(default-user)";
  } catch {
    return "(invalid-url)";
  }
}

/**
 * Resolve all configured tenant database targets from environment + `.dev.vars`:
 *   - `DATABASE_URL` -> "shared"
 *   - `ENTERPRISE_DATABASE_URL` -> "enterprise"
 *   - `TENANT_DATABASE_URLS` -> optional comma-separated `label=postgresql://...` pairs
 */
export function collectTenantDatabaseTargets(
  envVars: Record<string, string | undefined>
): TenantDatabaseTarget[] {
  const targets: TenantDatabaseTarget[] = [];
  const seenUrls = new Set<string>();

  const addTarget = (name: string, url: string | undefined) => {
    const trimmed = url?.trim();
    if (!trimmed) return;
    if (seenUrls.has(trimmed)) {
      throw new Error(
        `Duplicate database URL detected for tenant database target "${name}". Every tenant database must have its own database name.`
      );
    }
    seenUrls.add(trimmed);
    targets.push({ name, connectionString: trimmed });
  };

  addTarget("shared", envVars.DATABASE_URL);
  addTarget("enterprise", envVars.ENTERPRISE_DATABASE_URL);

  const extraRaw = envVars.TENANT_DATABASE_URLS?.trim();
  if (extraRaw) {
    for (const item of extraRaw.split(",")) {
      const entry = item.trim();
      if (!entry) continue;
      const eq = entry.indexOf("=");
      if (eq <= 0) {
        throw new Error(
          `Invalid TENANT_DATABASE_URLS entry "${entry}". Expected "label=postgresql://...".`
        );
      }
      const label = entry.slice(0, eq).trim();
      const url = entry.slice(eq + 1).trim();
      addTarget(label, url);
    }
  }

  return targets;
}

/**
 * Apply all numbered SQL migrations in `migrationsDir` to every configured
 * tenant database (shared + every dedicated enterprise database) in one run.
 */
export async function runMigrationsAcrossDatabases(
  targets: TenantDatabaseTarget[],
  migrationsDir: string = path.resolve(import.meta.dirname, "migrations")
): Promise<MultiDbMigrationEntry[]> {
  if (targets.length === 0) {
    throw new Error(
      "No tenant database URLs configured. Set DATABASE_URL (and ENTERPRISE_DATABASE_URL for the dedicated tier) in .dev.vars or the environment."
    );
  }

  const results: MultiDbMigrationEntry[] = [];
  for (const target of targets) {
    try {
      const res: MigrationResult = await runMigrations(target.connectionString, migrationsDir);
      results.push({
        name: target.name,
        database: describeSafeTarget(target.connectionString),
        applied: res.applied,
        skipped: res.skipped,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const safeTarget = describeSafeTarget(target.connectionString);
      const role = describeSafeRole(target.connectionString);
      throw new Error(
        `Failed migrating target "${target.name}" (${safeTarget} as role "${role}"): ${msg}`
      );
    }
  }
  return results;
}

async function main(): Promise<void> {
  const stepRoot = path.resolve(import.meta.dirname, "..");
  const dotVars = parseDotVars(path.join(stepRoot, ".dev.vars"));
  const merged: Record<string, string | undefined> = {
    DATABASE_URL: process.env.DATABASE_URL || dotVars.DATABASE_URL,
    ENTERPRISE_DATABASE_URL:
      process.env.ENTERPRISE_DATABASE_URL || dotVars.ENTERPRISE_DATABASE_URL,
    TENANT_DATABASE_URLS:
      process.env.TENANT_DATABASE_URLS || dotVars.TENANT_DATABASE_URLS,
  };

  const targets = collectTenantDatabaseTargets(merged);
  const results = await runMigrationsAcrossDatabases(targets);

  console.log(`Migrated ${results.length} tenant database(s):`);
  for (const r of results) {
    console.log(
      `  - ${r.name} (${r.database}): ${r.applied.length} applied, ${r.skipped.length} skipped`
    );
    if (r.applied.length > 0) {
      console.log(`      applied: ${r.applied.join(", ")}`);
    }
  }
}

const isCliEntry =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
