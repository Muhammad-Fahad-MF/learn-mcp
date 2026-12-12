import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { parseDotVars } from "./migrate.ts";

/**
 * Safely set the password of `stockroom_connector` without embedding secrets in SQL
 * migration files or interpolating raw strings into SQL.
 *
 * Passes the password as a bound parameter to `set_config(..., $1, true)` inside a
 * transaction and formats it with `%L` inside Postgres.
 */
export async function setConnectorRolePassword(
  ownerConnectionString: string,
  password: string,
  roleName: string = "stockroom_connector"
): Promise<void> {
  if (!ownerConnectionString) {
    throw new Error(
      "DATABASE_URL is required (owner connection string). Set it in .dev.vars or in the environment."
    );
  }
  if (!password || password.length < 16) {
    throw new Error(
      "Connector role password must be at least 16 characters. Pass CONNECTOR_ROLE_PASSWORD in the environment."
    );
  }
  if (!/^[a-z_][a-z0-9_]*$/.test(roleName)) {
    throw new Error(`Invalid role name: ${roleName}`);
  }

  const client = new Client({ connectionString: ownerConnectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err.message);
  });

  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      // Verify role exists and does not bypass RLS before setting its password.
      const roleCheck = await client.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
        "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1",
        [roleName]
      );
      const role = roleCheck.rows[0];
      if (!role) {
        throw new Error(
          `Role "${roleName}" does not exist yet. Run \`npm run db:migrate\` first.`
        );
      }
      if (role.rolbypassrls || role.rolsuper) {
        throw new Error(
          `Refusing to configure "${roleName}": role must have rolbypassrls=false and rolsuper=false.`
        );
      }

      await client.query("SELECT pg_advisory_xact_lock(hashtext('stockroom_connector_role_init'))");
      await client.query("SELECT set_config('app.connector_role_name', $1, true)", [roleName]);
      await client.query("SELECT set_config('app.connector_role_pw', $1, true)", [password]);
      await client.query(`
        DO $$
        BEGIN
          EXECUTE format(
            'ALTER ROLE %I WITH PASSWORD %L',
            current_setting('app.connector_role_name'),
            current_setting('app.connector_role_pw')
          );
        END
        $$;
      `);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const stepRoot = path.resolve(import.meta.dirname, "..");
  const dotVars = parseDotVars(path.join(stepRoot, ".dev.vars"));
  const databaseUrl = process.env.DATABASE_URL || dotVars.DATABASE_URL || "";
  const password = process.env.CONNECTOR_ROLE_PASSWORD || "";

  if (!password) {
    console.error(
      "Set CONNECTOR_ROLE_PASSWORD (at least 16 chars) in the environment, then run:"
    );
    console.error("  npm.cmd run db:set-connector-password");
    process.exit(1);
  }

  await setConnectorRolePassword(databaseUrl, password);
  console.log('Updated password for least-privilege role "stockroom_connector".');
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
