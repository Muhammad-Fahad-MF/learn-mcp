/**
 * Shared TypeScript contracts for the Step 09 Stockroom MCP App widgets.
 * Mirrors the `structuredContent` shapes returned by `src/sales/tools.ts`.
 */

export type OrderStatus = "pending" | "completed" | "shipped" | "cancelled";
export type CreatableOrderStatus = "pending" | "completed" | "shipped";
export type SummaryGroupBy = "month" | "product" | "customer";

export interface OrderListRow {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  city: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: string;
}

export interface ListOrdersPayload {
  orgId: string;
  filters: {
    fromDate: string | null;
    toDate: string | null;
    customerId: string | null;
    productId: string | null;
    status: OrderStatus | null;
  };
  pageSize: number;
  returnedCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  pageTotal: string;
  orders: OrderListRow[];
  truncated?: boolean;
  omittedCount?: number;
}

export interface OrderLineDetail {
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: string;
  lineTotal: string;
}

export interface OrderDetailPayload {
  orgId: string;
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  city: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: string;
  items: OrderLineDetail[];
}

export interface SalesSummaryPayload {
  orgId: string;
  groupBy: SummaryGroupBy;
  filters: {
    fromDate: string | null;
    toDate: string | null;
    includeCancelled: boolean;
  };
  totals: {
    orderCount: number;
    unitsSold: number;
    revenue: string;
  };
  rowCount: number;
  rows: Record<string, string | number | null>[];
  truncated?: boolean;
  omittedCount?: number;
}

export interface OrderFormCustomer {
  customerId: string;
  name: string;
  city: string;
}

export interface OrderFormProduct {
  productId: string;
  name: string;
  categoryName: string;
  catalogPrice: string;
}

export interface OrderFormCatalogPayload {
  orgId: string;
  todayUtc: string;
  customers: OrderFormCustomer[];
  products: OrderFormProduct[];
  prefill: {
    customerId: string | null;
    productId: string | null;
    quantity: number | null;
    orderDate: string | null;
    status: CreatableOrderStatus | null;
  };
}
