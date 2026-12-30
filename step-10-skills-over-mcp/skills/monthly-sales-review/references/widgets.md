# Choosing Stockroom Widgets During a Sales Review

Stockroom exposes three interactive MCP Apps widgets alongside text-only tools. Pick the screen that matches the user's intent and avoid opening duplicate widgets in the same turn when a text summary suffices.

| User intent | Tool to call | Widget opened | Why |
| --- | --- | --- | --- |
| Monthly revenue trend, top products, or top customers | `get_sales_summary` | `SalesChart` | Renders bar charts and an accessible data table with interactive dimension and cancelled-order toggles. |
| Browse, filter, or inspect individual orders | `list_orders` | `OrdersTable` | Renders a paginated table with status/date filters and expandable line items (`get_order`). |
| Place or draft a new order after a review | `open_order_form` | `OrderForm` | Preloads the company's customers and products so the user reviews totals before `create_order` runs. |
| Category mix, city breakdown, AOV trend, status mix, repeat buyers | `answer_business_question` | *(text only)* | Covers specialized SQL breakdowns that do not have a dedicated chart widget. |
| Verify discount caps, return windows, or credit terms | `search_sales_policy` | *(text only)* | Semantic search over company policy passages with document + line citations. |

## Rules for Non-UI or Text-Only Clients

Every widget tool (`get_sales_summary`, `list_orders`, `open_order_form`) also returns a full readable text fallback in `content[0].text`. Do not say "see the chart above" as your only answer — always include the key headline figures and takeaways in prose so the review is complete in every client.
