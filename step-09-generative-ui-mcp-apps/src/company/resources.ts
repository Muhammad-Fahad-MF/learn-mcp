/**
 * Tenant-scoped MCP resources.
 *
 * Every resource receives the verified `TenantContext` resolved once per request
 * and reads strictly through `forTenant(tenant, ...)` or tenant-scoped KV keys.
 * Guessed foreign URIs (such as another company's order ID) return the exact
 * same "not found" error as a non-existent record — never leaking existence.
 */

import { env } from "cloudflare:workers";
import {
  ResourceNotFoundError as McpResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { Env } from "../auth/index";
import { forTenant } from "../db/worker";
import { formatOrderDetailAsText, getOrderById, listOrders } from "../sales/queries";
import { logSafeDbError, ResourceNotFoundError, safeDbErrorMessage } from "../shared/errors";
import type { TenantContext } from "../tenant/index";
import { formatCompanySettingsAsText, getCompanySettings } from "./settings";

export const COMPANY_SETTINGS_URI = "stockroom://company/settings";
export const ORDER_URI_TEMPLATE = "stockroom://orders/{orderId}";

export function orderResourceUri(orderId: string): string {
  return `stockroom://orders/${encodeURIComponent(orderId)}`;
}

export function registerCompanyResources(
  server: McpServer,
  tenant: TenantContext | null
): void {
  const workerEnv = env as unknown as Env;

  // 1. Static tenant-scoped resource: current company's settings (KV-cached + Neon RLS)
  server.registerResource(
    "company_settings",
    COMPANY_SETTINGS_URI,
    {
      title: "Company settings",
      description:
        "Per-company sales settings (currency, fiscal year start month, and sales threshold) " +
        "for the signed-in user's company.",
      mimeType: "text/plain",
    },
    async (uri) => {
      if (!tenant) {
        throw new McpResourceNotFoundError(
          uri.href,
          "Company settings require a signed-in company context."
        );
      }
      try {
        const settings = await getCompanySettings(tenant, workerEnv.SETTINGS_KV);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: formatCompanySettingsAsText(settings),
            },
          ],
        };
      } catch (error) {
        logSafeDbError("resource:company_settings", error);
        throw new McpResourceNotFoundError(
          uri.href,
          safeDbErrorMessage(error, "Reading company settings")
        );
      }
    }
  );

  // 2. Parameterized tenant-scoped resource: single order by orderId
  server.registerResource(
    "order_detail",
    new ResourceTemplate(ORDER_URI_TEMPLATE, {
      list: async () => {
        if (!tenant) {
          return { resources: [] };
        }
        try {
          const page = await forTenant(tenant, (client) =>
            listOrders(client, tenant.orgId, { limit: 25 })
          );
          return {
            resources: page.orders.map((order) => ({
              uri: orderResourceUri(order.orderId),
              name: order.orderId,
              title: `Order ${order.orderId} (${order.customerName})`,
              description: `${order.orderDate} — ${order.status} — ${order.orderTotal}`,
              mimeType: "text/plain",
            })),
          };
        } catch (error) {
          logSafeDbError("resource:list_orders", error);
          return { resources: [] };
        }
      },
    }),
    {
      title: "Company order details",
      description:
        "Line-by-line order details addressed as stockroom://orders/{orderId}, " +
        "strictly scoped to the signed-in user's company.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      if (!tenant) {
        throw new McpResourceNotFoundError(
          uri.href,
          "Order resources require a signed-in company context."
        );
      }
      const orderId = String(variables.orderId ?? "").trim();
      if (!orderId) {
        throw new McpResourceNotFoundError(uri.href, "Order not found.");
      }

      try {
        const order = await forTenant(tenant, (client) =>
          getOrderById(client, tenant.orgId, orderId)
        );
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: formatOrderDetailAsText(order),
            },
          ],
        };
      } catch (error) {
        if (error instanceof ResourceNotFoundError) {
          // Identical wording for missing orders and foreign-company orders.
          throw new McpResourceNotFoundError(uri.href, "Order not found.");
        }
        logSafeDbError("resource:order_detail", error);
        throw new McpResourceNotFoundError(
          uri.href,
          safeDbErrorMessage(error, "Reading order resource")
        );
      }
    }
  );
}
