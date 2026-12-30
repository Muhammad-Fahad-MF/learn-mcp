/**
 * Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640) integration using
 * MCP SDK v2's built-in `@modelcontextprotocol/server/ext/skills`.
 *
 * What the SDK's `SkillsExtension` handles for us:
 * - Declares `capabilities.extensions["io.modelcontextprotocol/skills"]`
 * - Registers `skills/list`, `skills/get`, `resources/directory/read`, and the
 *   `skill://{+path}` resource template for `resources/read`
 * - Validates every skill entry (URI shape, frontmatter name === directory name,
 *   SHA-256 digests, sizes, no query/fragment) via `skillEntry(...)`
 * - Attaches `ttlMs` and `cacheScope` on every 2026-07-28 response and resource
 *
 * What our server still decides:
 * - Authorization and tenant visibility: every caller sees the shared
 *   `monthly-sales-review` skill, and ONLY the signed-in company's verified
 *   `tenant.orgId` can list, get, or read `company-playbook` at
 *   `skill://stockroom/companies/<orgId>/company-playbook/SKILL.md`.
 * - Cache scope: `cacheHint: { ttlMs: 0, cacheScope: "private" }` guarantees no
 *   shared/public cache can ever hand one company's skill list or playbook to another,
 *   and admin edits via `update_company_playbook` immediately surface new SHA-256
 *   digests so clients re-prompt the user for approval.
 */

import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  DIRECTORY_MIME_TYPE,
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { SHARED_MONTHLY_SALES_REVIEW_FILES } from "../../dist/skills/bundles";
import type { Env } from "../auth/index";
import type { TenantContext } from "../tenant/index";
import { getCompanyPlaybook } from "./playbook";
import {
  COMPANY_PLAYBOOK_SKILL_NAME,
  renderCompanyPlaybookSkillMarkdown,
} from "./render-playbook";

export const SHARED_SKILL_NAME = "monthly-sales-review";
export const SHARED_SKILL_PATH = `stockroom/${SHARED_SKILL_NAME}`;
export const SHARED_SKILL_ROOT_URI = `skill://${SHARED_SKILL_PATH}`;
export const SHARED_SKILL_URI = `${SHARED_SKILL_ROOT_URI}/SKILL.md`;
export const SHARED_WIDGETS_REF_URI = `${SHARED_SKILL_ROOT_URI}/references/widgets.md`;

/**
 * Validate orgId before placing it in a `skill://` path segment so path traversal
 * (`..`, `/`) can never occur even if an unexpected ID format appears.
 */
function safeOrgSegment(orgId: string): string {
  if (!orgId || orgId.includes("/") || orgId.includes("\\") || orgId === "." || orgId === "..") {
    throw new Error("Invalid tenant orgId for skill URI.");
  }
  return orgId;
}

export function companyPlaybookPath(orgId: string): string {
  return `stockroom/companies/${safeOrgSegment(orgId)}/${COMPANY_PLAYBOOK_SKILL_NAME}`;
}

export function companyPlaybookRootUri(orgId: string): string {
  return `skill://${companyPlaybookPath(orgId)}`;
}

export function companyPlaybookUri(orgId: string): string {
  return `${companyPlaybookRootUri(orgId)}/SKILL.md`;
}

function canonicalizeUri(uri: string): string | undefined {
  try {
    return new URL(uri).href;
  } catch {
    return undefined;
  }
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

// Memoize the immutable shared skill entry once per Worker isolate.
let cachedSharedEntryPromise: Promise<Skill> | null = null;

export function getSharedMonthlySalesReviewEntry(): Promise<Skill> {
  if (!cachedSharedEntryPromise) {
    cachedSharedEntryPromise = skillEntry(SHARED_SKILL_PATH, {
      ...SHARED_MONTHLY_SALES_REVIEW_FILES,
    });
  }
  return cachedSharedEntryPromise;
}

/**
 * Build the caller's per-company `company-playbook` skill entry and markdown content
 * strictly from the verified `TenantContext` (never from input).
 */
async function loadCompanyPlaybookSkill(
  tenant: TenantContext,
  workerEnv: Env
): Promise<{ entry: Skill; markdown: string }> {
  const playbook = await getCompanyPlaybook(tenant, workerEnv.SETTINGS_KV);
  const markdown = renderCompanyPlaybookSkillMarkdown(playbook);
  const entry = await skillEntry(companyPlaybookPath(tenant.orgId), {
    "SKILL.md": markdown,
  });
  return { entry, markdown };
}

function createStockroomSkillSource(
  tenant: TenantContext | null,
  workerEnv: Env
): SkillSource {
  const sharedFilesByUri = new Map<string, string>();
  for (const [relPath, content] of Object.entries(SHARED_MONTHLY_SALES_REVIEW_FILES)) {
    const uri = canonicalizeUri(`${SHARED_SKILL_ROOT_URI}/${relPath}`);
    if (uri) {
      sharedFilesByUri.set(uri, content);
    }
  }

  return {
    async list() {
      const shared = await getSharedMonthlySalesReviewEntry();
      if (!tenant) {
        return { skills: [shared] };
      }

      const { entry: companyEntry } = await loadCompanyPlaybookSkill(tenant, workerEnv);
      const skills = [shared, companyEntry].sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
      return { skills };
    },

    async get(uri) {
      const canonical = canonicalizeUri(uri);
      if (!canonical) return undefined;

      if (canonical === canonicalizeUri(SHARED_SKILL_URI)) {
        return getSharedMonthlySalesReviewEntry();
      }

      if (tenant && canonical === canonicalizeUri(companyPlaybookUri(tenant.orgId))) {
        const { entry } = await loadCompanyPlaybookSkill(tenant, workerEnv);
        return entry;
      }

      // Return undefined for both nonexistent URIs and foreign-company playbooks
      // so the client gets an identical "No skill is served at ..." error.
      return undefined;
    },

    async read(uri): Promise<SkillReadResult | undefined> {
      const canonical = canonicalizeUri(uri);
      if (!canonical) return undefined;

      const sharedContent = sharedFilesByUri.get(canonical);
      if (sharedContent !== undefined) {
        return { text: sharedContent, mimeType: "text/markdown" };
      }

      if (tenant && canonical === canonicalizeUri(companyPlaybookUri(tenant.orgId))) {
        const { markdown } = await loadCompanyPlaybookSkill(tenant, workerEnv);
        return { text: markdown, mimeType: "text/markdown" };
      }

      // Identical ResourceNotFoundError for missing files and foreign-company playbooks.
      return undefined;
    },

    async readDirectory(uri) {
      const canonical = canonicalizeUri(uri);
      if (!canonical) return undefined;

      if (canonical === canonicalizeUri(SHARED_SKILL_ROOT_URI)) {
        const skillMd = SHARED_MONTHLY_SALES_REVIEW_FILES["SKILL.md"] ?? "";
        return {
          resources: [
            {
              uri: SHARED_SKILL_URI,
              name: "SKILL.md",
              mimeType: "text/markdown",
              size: byteLength(skillMd),
            },
            {
              uri: `${SHARED_SKILL_ROOT_URI}/references`,
              name: "references",
              mimeType: DIRECTORY_MIME_TYPE,
            },
          ],
        };
      }

      if (canonical === canonicalizeUri(`${SHARED_SKILL_ROOT_URI}/references`)) {
        const widgetsMd = SHARED_MONTHLY_SALES_REVIEW_FILES["references/widgets.md"] ?? "";
        return {
          resources: [
            {
              uri: SHARED_WIDGETS_REF_URI,
              name: "widgets.md",
              mimeType: "text/markdown",
              size: byteLength(widgetsMd),
            },
          ],
        };
      }

      if (tenant && canonical === canonicalizeUri(companyPlaybookRootUri(tenant.orgId))) {
        const { markdown } = await loadCompanyPlaybookSkill(tenant, workerEnv);
        return {
          resources: [
            {
              uri: companyPlaybookUri(tenant.orgId),
              name: "SKILL.md",
              mimeType: "text/markdown",
              size: byteLength(markdown),
            },
          ],
        };
      }

      return undefined;
    },

    async listResources() {
      const shared = await getSharedMonthlySalesReviewEntry();
      const sharedManifest = SHARED_MONTHLY_SALES_REVIEW_FILES["SKILL.md"] ?? "";
      const resources = [
        {
          uri: shared.uri,
          name: shared.frontmatter.name,
          description: shared.frontmatter.description,
          mimeType: "text/markdown",
          size: byteLength(sharedManifest),
        },
      ];

      if (tenant) {
        const { entry, markdown } = await loadCompanyPlaybookSkill(tenant, workerEnv);
        resources.push({
          uri: entry.uri,
          name: entry.frontmatter.name,
          description: entry.frontmatter.description,
          mimeType: "text/markdown",
          size: byteLength(markdown),
        });
      }

      resources.sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
      return resources;
    },
  };
}

/**
 * Attach the MCP Skills extension (`io.modelcontextprotocol/skills`) to a per-request
 * `McpServer`. Always uses `cacheScope: "private"` and `ttlMs: 0` so per-company skill
 * lists and playbooks are never served from a shared cache and digest updates propagate
 * immediately after an admin edits the playbook.
 */
export function attachStockroomSkills(
  server: McpServer,
  tenant: TenantContext | null
): void {
  const workerEnv = env as unknown as Env;
  const extension = new SkillsExtension({
    source: createStockroomSkillSource(tenant, workerEnv),
    baseUri: "skill://stockroom",
    cacheHint: { ttlMs: 0, cacheScope: "private" },
    strict: true,
  });
  extension.attach(server);
}
