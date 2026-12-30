import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { forTenantDb } from "../src/db/client.ts";
import { extractPolicyTitle, splitPolicyIntoPassages } from "../src/retrieval/chunker.ts";
import {
  createTestEmbedder,
  createWorkersAiRestEmbedder,
  toVectorLiteral,
  type Embedder,
} from "../src/retrieval/embedder.ts";
import { replacePolicyDocument } from "../src/retrieval/queries.ts";
import { parseDotVars } from "./migrate.ts";

export interface PolicyFileInput {
  documentId: string;
  title: string;
  rawContent: string;
}

export interface EmbedOrgResult {
  orgId: string;
  provider: string;
  model: string;
  documentsLoaded: number;
  passagesLoaded: number;
  productsEmbedded: number;
}

/**
 * Default plain-sentence descriptions matching migration 008 for backfilling any
 * already-seeded company on a branched Neon database whose `products.description` is blank.
 */
export const DEFAULT_PRODUCT_DESCRIPTIONS: Record<string, string> = {
  "PROD-01":
    "Rugged handheld 1D and 2D wireless barcode scanner built for fast warehouse receiving, pallet tracking, and point-of-sale checkout.",
  "PROD-02":
    "High-speed direct thermal desktop printer for shipping labels, inventory barcodes, and compliance stickers without ink cartridges.",
  "PROD-03":
    "Space-saving thermal POS receipt printer with automatic paper cutter for retail counters and delivery desks.",
  "PROD-04":
    "Ten-roll pack of smudge-resistant adhesive thermal shipping labels sized for parcels, cartons, and warehouse shelf tags.",
  "PROD-05":
    "Bulk case of fifty BPA-free thermal receipt paper rolls compatible with standard retail point-of-sale terminals.",
  "PROD-06":
    "Six-pack of general-purpose wax thermal transfer ribbons for crisp, durable printing on paper shipping and pallet labels.",
  "PROD-07":
    "Five-tier heavy-gauge steel warehouse shelving rack rated for bulk pallet cartons, stockrooms, and back-office inventory storage.",
  "PROD-08":
    "Twelve-pack of open-front stackable plastic parts bins for organizing fasteners, spare components, and small retail SKUs on racks.",
  "PROD-09":
    "Four-pack of insulated heavy-duty polypropylene pallet totes with tight-sealing lids designed for cold-storage transport and keeping vaccines, medicines, and perishable food chilled in transit.",
  "PROD-10":
    "Bundle of fifty double-wall corrugated cardboard shipping boxes engineered to protect fragile wholesale orders during freight transit.",
  "PROD-11":
    "Thirty-six-roll carton of high-tack acrylic industrial packing tape for sealing heavy shipping boxes in cold or warm warehouses.",
  "PROD-12":
    "Long-range UHF RFID handheld inventory reader for rapid cycle counting of tagged pallets and stockroom cages without line of sight.",
};

/**
 * Load all Markdown policy files from a directory (`policies/company-a` or `policies/company-b`).
 */
export async function loadPolicyFilesFromDir(dirPath: string): Promise<PolicyFileInput[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const docs: PolicyFileInput[] = [];
  for (const filename of mdFiles) {
    const rawContent = await readFile(path.join(dirPath, filename), "utf8");
    docs.push({
      documentId: filename,
      title: extractPolicyTitle(rawContent, filename),
      rawContent,
    });
  }
  return docs;
}

/**
 * Split, embed, and atomically load all policy documents from `policyDir` into `orgId`
 * under forced RLS (`forTenantDb`).
 */
export async function embedPoliciesForOrg(
  connectionString: string,
  orgId: string,
  policyDir: string,
  embedder: Embedder
): Promise<{ documentsLoaded: number; passagesLoaded: number }> {
  const docs = await loadPolicyFilesFromDir(policyDir);
  let passagesLoaded = 0;

  for (const doc of docs) {
    const drafts = splitPolicyIntoPassages(doc.rawContent);
    const vectors = await embedder.embed(drafts.map((d) => d.content));
    const passagesWithVectors = drafts.map((d, idx) => ({
      line: d.line,
      content: d.content,
      embedding: vectors[idx]!,
    }));

    await forTenantDb(connectionString, { orgId }, (client) =>
      replacePolicyDocument(client, orgId, {
        documentId: doc.documentId,
        title: doc.title,
        passages: passagesWithVectors,
      })
    );
    passagesLoaded += drafts.length;
  }

  return { documentsLoaded: docs.length, passagesLoaded };
}

/**
 * Backfill any blank default product descriptions for `orgId`, then embed every
 * product's `name + description` and save `description_embedding vector(1024)` under RLS.
 */
export async function embedProductsForOrg(
  connectionString: string,
  orgId: string,
  embedder: Embedder
): Promise<number> {
  const products = await forTenantDb(connectionString, { orgId }, async (client) => {
    const res = await client.query<{
      product_id: string;
      name: string;
      description: string;
    }>(
      `SELECT product_id, name, description
       FROM public.products
       WHERE org_id = $1
       ORDER BY product_id ASC`,
      [orgId]
    );

    const hydrated: Array<{ productId: string; name: string; description: string }> = [];
    for (const row of res.rows) {
      let desc = row.description.trim();
      if (!desc) {
        desc = DEFAULT_PRODUCT_DESCRIPTIONS[row.product_id] ?? row.name;
        await client.query(
          `UPDATE public.products
           SET description = $3
           WHERE org_id = $1 AND product_id = $2`,
          [orgId, row.product_id, desc]
        );
      }
      hydrated.push({ productId: row.product_id, name: row.name, description: desc });
    }
    return hydrated;
  });

  if (products.length === 0) return 0;

  const vectors = await embedder.embed(products.map((p) => `${p.name}. ${p.description}`));

  await forTenantDb(connectionString, { orgId }, async (client) => {
    for (let i = 0; i < products.length; i++) {
      const p = products[i]!;
      const vectorLiteral = toVectorLiteral(vectors[i]!);
      await client.query(
        `UPDATE public.products
         SET description_embedding = $3::vector
         WHERE org_id = $1 AND product_id = $2`,
        [orgId, p.productId, vectorLiteral]
      );
    }
  });

  return products.length;
}

/**
 * Resolve the CLI embedder from environment / `.dev.vars`.
 * Uses `WORKERS_AI_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` by default (never `CLOUDFLARE_API_TOKEN`),
 * or the deterministic test embedder when `EMBEDDING_PROVIDER=test`.
 */
export function resolveCliEmbedder(stepRoot: string): Embedder {
  const dotVars = parseDotVars(path.join(stepRoot, ".dev.vars"));
  const provider = (process.env.EMBEDDING_PROVIDER || dotVars.EMBEDDING_PROVIDER || "")
    .trim()
    .toLowerCase();

  if (provider === "test") {
    return createTestEmbedder();
  }

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || dotVars.CLOUDFLARE_ACCOUNT_ID || "";
  const apiToken = process.env.WORKERS_AI_API_TOKEN || dotVars.WORKERS_AI_API_TOKEN || "";
  return createWorkersAiRestEmbedder({ accountId, apiToken });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const useEnterprise = args.includes("--enterprise");
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const orgId = getFlag("--org")?.trim();
  const profile = (getFlag("--profile")?.trim() || "company-a") as "company-a" | "company-b";

  if (!orgId || (profile !== "company-a" && profile !== "company-b")) {
    console.error(
      "Usage: npm.cmd run embed -- --org <ORG_ID> --profile <company-a|company-b> [--enterprise]"
    );
    console.error("Examples:");
    console.error("  npm.cmd run embed -- --org <COMPANY_A_ORG_ID> --profile company-a");
    console.error(
      "  npm.cmd run embed -- --org <COMPANY_B_ORG_ID> --profile company-b --enterprise"
    );
    process.exit(1);
  }

  const stepRoot = path.resolve(import.meta.dirname, "..");
  const dotVars = parseDotVars(path.join(stepRoot, ".dev.vars"));
  const envKey = useEnterprise ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL";
  const connectionString = process.env[envKey] || dotVars[envKey] || "";

  if (!connectionString) {
    throw new Error(`${envKey} is required in .dev.vars or the environment.`);
  }

  const embedder = resolveCliEmbedder(stepRoot);
  const policyDir = path.join(stepRoot, "policies", profile);

  const policyStats = await embedPoliciesForOrg(connectionString, orgId, policyDir, embedder);
  const productsEmbedded = await embedProductsForOrg(connectionString, orgId, embedder);

  const summary: EmbedOrgResult = {
    orgId,
    provider: embedder.provider,
    model: embedder.model,
    documentsLoaded: policyStats.documentsLoaded,
    passagesLoaded: policyStats.passagesLoaded,
    productsEmbedded,
  };

  console.log(
    `Embedded ${profile} into org "${orgId}" (${useEnterprise ? "enterprise" : "shared"} DB) using ${embedder.model} (${embedder.dimensions} dims):`
  );
  console.log(JSON.stringify(summary, null, 2));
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
