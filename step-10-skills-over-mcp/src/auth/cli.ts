/**
 * CLI-only Better Auth instance for schema generation (`npx auth generate`).
 * Never imported by Worker code.
 */

import { betterAuth } from "better-auth";
import { DatabaseSync } from "node:sqlite";
import { authOptions } from "./options";

const db = new DatabaseSync(":memory:");

export default betterAuth(
  authOptions({
    database: db,
    baseURL: "http://localhost:8787",
    secret: "cli-only-placeholder-for-schema-generation",
  }) as any
);
