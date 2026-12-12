import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Parse a .dev.vars-style file into key-value pairs without logging secrets.
 */
export function parseDotVars(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  const raw = readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Apply numbered `*.sql` files in `migrationsDir` in lexicographical order.
 *
 * Each unapplied file runs inside its own transaction (`BEGIN` / `COMMIT`,
 * rolling back on failure) and is recorded with its SHA-256 checksum in
 * `public.schema_migrations`.
 */
export async function runMigrations(
  connectionString: string,
  migrationsDir: string = path.resolve(import.meta.dirname, "migrations")
): Promise<MigrationResult> {
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is required to run migrations. Set it in .dev.vars or pass DATABASE_URL in the environment."
    );
  }

  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Migration Postgres client error:", err.message);
  });

  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existing = await client.query<{ filename: string; checksum: string }>(
      "SELECT filename, checksum FROM public.schema_migrations"
    );
    const appliedChecksums = new Map(existing.rows.map((r) => [r.filename, r.checksum]));

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const filename of sqlFiles) {
      const fullPath = path.join(migrationsDir, filename);
      const sql = await readFile(fullPath, "utf8");
      const checksum = sha256(sql);

      const recorded = appliedChecksums.get(filename);
      if (recorded !== undefined) {
        if (recorded !== checksum) {
          throw new Error(
            `Migration ${filename} was modified after being applied (expected checksum ${recorded}, got ${checksum}). Add a new numbered migration instead of editing an applied one.`
          );
        }
        skipped.push(filename);
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)",
          [filename, checksum]
        );
        await client.query("COMMIT");
        applied.push(filename);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Migration ${filename} failed: ${msg}`);
      }
    }

    return { applied, skipped };
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const stepRoot = path.resolve(import.meta.dirname, "..");
  const dotVars = parseDotVars(path.join(stepRoot, ".dev.vars"));
  const databaseUrl = process.env.DATABASE_URL || dotVars.DATABASE_URL || "";

  const result = await runMigrations(databaseUrl);
  console.log(
    `Migrations complete: ${result.applied.length} applied, ${result.skipped.length} skipped.`
  );
  if (result.applied.length > 0) {
    console.log(`Applied: ${result.applied.join(", ")}`);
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
