/**
 * Registers Stockroom's self-contained MCP Apps widgets as `ui://` resources
 * using the standard `@modelcontextprotocol/ext-apps/server` API.
 *
 * Security & portability guarantees:
 * - Zero external network origins: CSP declares empty `connectDomains`,
 *   `resourceDomains`, and `baseUriDomains` so every script/style runs from
 *   the inlined single-file HTML bundle.
 * - Zero client-specific APIs: works identically in claude.ai, Claude Desktop,
 *   ChatGPT, and any other host supporting MCP Apps (`text/html;profile=mcp-app`).
 * - Widgets hold no tenant data of their own: they are static UI bundles that
 *   receive only the signed-in company's tool result and call tools back through
 *   the host under the caller's OAuth token.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_BUNDLES, type WidgetBundleKey } from "../../dist/widgets/bundles";

export const WIDGET_URIS = {
  ORDERS_TABLE: "ui://stockroom/orders-table.html",
  SALES_CHART: "ui://stockroom/sales-chart.html",
  ORDER_FORM: "ui://stockroom/order-form.html",
} as const;

export const WIDGET_RESOURCE_CSP = {
  connectDomains: [] as string[],
  resourceDomains: [] as string[],
  baseUriDomains: [] as string[],
};

interface WidgetResourceDef {
  readonly key: WidgetBundleKey;
  readonly name: string;
  readonly uri: string;
  readonly description: string;
}

export const WIDGET_RESOURCES: readonly WidgetResourceDef[] = [
  {
    key: "orders-table",
    name: "Stockroom Orders Table",
    uri: WIDGET_URIS.ORDERS_TABLE,
    description:
      "Interactive paginated orders table with status/date filters and expandable line-item details for the signed-in company.",
  },
  {
    key: "sales-chart",
    name: "Stockroom Sales Chart",
    uri: WIDGET_URIS.SALES_CHART,
    description:
      "Interactive sales summary chart and accessible data table grouped by month, product, or customer for the signed-in company.",
  },
  {
    key: "order-form",
    name: "Stockroom Order Entry Form",
    uri: WIDGET_URIS.ORDER_FORM,
    description:
      "Interactive order-entry form using the signed-in company's customer and product catalog; submits new orders through create_order.",
  },
];

export function registerWidgetResources(server: McpServer): void {
  const uiMeta = {
    ui: {
      csp: WIDGET_RESOURCE_CSP,
      prefersBorder: true,
    },
  };

  for (const def of WIDGET_RESOURCES) {
    registerAppResource(
      server,
      def.name,
      def.uri,
      {
        description: def.description,
        mimeType: RESOURCE_MIME_TYPE,
        _meta: uiMeta,
      },
      async () => ({
        contents: [
          {
            uri: def.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: WIDGET_BUNDLES[def.key],
            _meta: uiMeta,
          },
        ],
      })
    );
  }
}
