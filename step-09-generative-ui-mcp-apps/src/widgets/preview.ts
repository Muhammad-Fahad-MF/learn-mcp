/**
 * Local-dev-only widget preview harness (`/widget-preview/<widget>`).
 *
 * Follows book Field Guide F1 ("Testing a page") and `.claude/skills/build-mcp-app`:
 * test each widget standalone in a normal browser tab across populated, empty,
 * error, XSS-safety, and light/dark theme states before testing in Claude and ChatGPT.
 *
 * Automatically disabled (returns 404) whenever `BETTER_AUTH_URL` is not localhost/127.0.0.1.
 */

import type { Env } from "../auth/index";
import { WIDGET_BUNDLES, type WidgetBundleKey } from "../../dist/widgets/bundles";

function isLocalDev(env: Env): boolean {
  try {
    const host = new URL(env.BETTER_AUTH_URL).hostname;
    return host === "localhost" || host === "127.0.0.1";
  } catch {
    return false;
  }
}

function samplePayload(key: WidgetBundleKey, state: string): Record<string, unknown> {
  if (state === "error") {
    return {
      isError: true,
      content: [{ type: "text", text: "Simulated server error: could not load company records." }],
    };
  }

  if (key === "orders-table") {
    const orders =
      state === "empty"
        ? []
        : state === "xss"
          ? [
              {
                orderId: "ORD-XSS-001",
                orderDate: "2026-12-10",
                status: "pending",
                customerId: "CUST-XSS",
                customerName: '<img src=x onerror=alert("xss")> Acme & Co',
                city: "<script>alert(1)</script>Karachi",
                lineCount: 1,
                totalUnits: 2,
                orderTotal: "199.98",
              },
            ]
          : [
              {
                orderId: "ORD-2026-104",
                orderDate: "2026-12-10",
                status: "completed",
                customerId: "CUST-01",
                customerName: "Crescent Wholesale",
                city: "Karachi",
                lineCount: 2,
                totalUnits: 14,
                orderTotal: "1240.50",
              },
              {
                orderId: "ORD-2026-103",
                orderDate: "2026-12-08",
                status: "shipped",
                customerId: "CUST-02",
                customerName: "Indus Mart",
                city: "Lahore",
                lineCount: 1,
                totalUnits: 5,
                orderTotal: "425.00",
              },
              {
                orderId: "ORD-2026-102",
                orderDate: "2026-12-05",
                status: "pending",
                customerId: "CUST-03",
                customerName: "Margalla Traders",
                city: "Islamabad",
                lineCount: 3,
                totalUnits: 20,
                orderTotal: "2180.00",
              },
              {
                orderId: "ORD-2026-101",
                orderDate: "2026-12-01",
                status: "cancelled",
                customerId: "CUST-01",
                customerName: "Crescent Wholesale",
                city: "Karachi",
                lineCount: 1,
                totalUnits: 2,
                orderTotal: "120.00",
              },
            ];

    return {
      structuredContent: {
        orgId: "preview-org",
        filters: {
          fromDate: null,
          toDate: null,
          customerId: null,
          productId: null,
          status: null,
        },
        pageSize: 10,
        returnedCount: orders.length,
        hasMore: false,
        nextCursor: null,
        pageTotal: orders
          .reduce((sum, o) => sum + Number(o.orderTotal), 0)
          .toFixed(2),
        orders,
      },
    };
  }

  if (key === "sales-chart") {
    const rows =
      state === "empty"
        ? []
        : [
            { month: "2026-07", order_count: 8, units_sold: 42, revenue: "3120.00" },
            { month: "2026-08", order_count: 11, units_sold: 65, revenue: "4890.50" },
            { month: "2026-09", order_count: 9, units_sold: 51, revenue: "3940.00" },
            { month: "2026-10", order_count: 14, units_sold: 88, revenue: "6410.25" },
            { month: "2026-11", order_count: 16, units_sold: 96, revenue: "7280.00" },
          ];
    return {
      structuredContent: {
        orgId: "preview-org",
        groupBy: "month",
        filters: { fromDate: null, toDate: null, includeCancelled: false },
        totals: {
          orderCount: rows.reduce((s, r) => s + r.order_count, 0),
          unitsSold: rows.reduce((s, r) => s + r.units_sold, 0),
          revenue: rows.reduce((s, r) => s + Number(r.revenue), 0).toFixed(2),
        },
        rowCount: rows.length,
        rows,
      },
    };
  }

  return {
    structuredContent: {
      orgId: "preview-org",
      todayUtc: "2026-12-12",
      customers:
        state === "empty"
          ? []
          : [
              { customerId: "CUST-01", name: "Crescent Wholesale", city: "Karachi" },
              { customerId: "CUST-02", name: "Indus Mart", city: "Lahore" },
            ],
      products:
        state === "empty"
          ? []
          : [
              {
                productId: "PROD-01",
                name: "Barcode Scanner Pro",
                categoryName: "Hardware",
                catalogPrice: "149.00",
              },
              {
                productId: "PROD-02",
                name: "Thermal Label Printer",
                categoryName: "Hardware",
                catalogPrice: "229.50",
              },
              {
                productId: "PROD-09",
                name: "Insulated Cold-Chain Box",
                categoryName: "Logistics",
                catalogPrice: "89.00",
              },
            ],
      prefill: {
        customerId: null,
        productId: null,
        quantity: null,
        orderDate: null,
        status: null,
      },
    },
  };
}

export function widgetPreviewPage(request: Request, env: Env): Response {
  if (!isLocalDev(env)) {
    return new Response("Not found", { status: 404 });
  }

  const url = new URL(request.url);
  const slug = url.pathname.replace(/^\/widget-preview\//, "").trim() as WidgetBundleKey;
  if (!(slug in WIDGET_BUNDLES)) {
    return new Response(
      "Unknown widget preview. Try /widget-preview/orders-table, /widget-preview/sales-chart, or /widget-preview/order-form",
      { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } }
    );
  }

  const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
  const state = url.searchParams.get("state") ?? "populated";
  const initialResult = samplePayload(slug, state);

  const previewShim = `<script>
window.__STOCKROOM_PREVIEW__ = {
  initialTheme: ${JSON.stringify(theme)},
  initialResult: ${JSON.stringify(initialResult).replace(/<\//g, "<\\/")},
  async callServerTool(req) {
    console.log("[preview] callServerTool", req);
    if (req.name === "create_order") {
      return {
        structuredContent: {
          orgId: "preview-org",
          orderId: "ORD-PREVIEW-999",
          orderDate: req.arguments.orderDate || "2026-12-12",
          status: req.arguments.status || "pending",
          customerId: req.arguments.customerId,
          customerName: "Preview Customer",
          city: "Karachi",
          lineCount: req.arguments.items.length,
          totalUnits: req.arguments.items.reduce((s, i) => s + i.quantity, 0),
          orderTotal: "298.00",
          items: req.arguments.items.map((i) => ({
            productId: i.productId,
            productName: "Preview " + i.productId,
            quantity: i.quantity,
            unitPrice: "149.00",
            lineTotal: (149 * i.quantity).toFixed(2)
          }))
        }
      };
    }
    if (req.name === "get_order") {
      return {
        structuredContent: {
          orgId: "preview-org",
          orderId: req.arguments.orderId,
          orderDate: "2026-12-10",
          status: "completed",
          customerId: "CUST-01",
          customerName: "Crescent Wholesale",
          city: "Karachi",
          lineCount: 1,
          totalUnits: 2,
          orderTotal: "298.00",
          items: [
            { productId: "PROD-01", productName: "Barcode Scanner Pro", quantity: 2, unitPrice: "149.00", lineTotal: "298.00" }
          ]
        }
      };
    }
    return ${JSON.stringify(initialResult).replace(/<\//g, "<\\/")};
  },
  async sendMessage(msg) { console.log("[preview] sendMessage", msg); },
  async updateModelContext(ctx) { console.log("[preview] updateModelContext", ctx); }
};
</script>`;

  const html = WIDGET_BUNDLES[slug].replace("<div id=\"root\"></div>", `<div id="root"></div>\n${previewShim}`);

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Mirrors the MCP Apps strict zero-external-origin sandbox CSP while allowing the inlined bundle.
      "Content-Security-Policy":
        "frame-ancestors 'none'; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
    },
  });
}
