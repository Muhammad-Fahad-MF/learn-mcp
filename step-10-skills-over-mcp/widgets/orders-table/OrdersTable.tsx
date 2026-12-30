import React, { useEffect, useState } from "react";
import {
  extractErrorMessage,
  extractStructuredPayload,
  formatInteger,
  formatMoney,
  formatStatusLabel,
} from "../shared/format";
import type { ListOrdersPayload, OrderDetailPayload, OrderStatus } from "../shared/types";
import { useStockroomApp } from "../shared/useStockroomApp";

const STATUS_OPTIONS: readonly { value: "" | OrderStatus; label: string }[] = [
  { value: "", label: "All statuses" },
  { value: "pending", label: "Pending" },
  { value: "completed", label: "Completed" },
  { value: "shipped", label: "Shipped" },
  { value: "cancelled", label: "Cancelled" },
];

export function OrdersTable(): React.ReactElement {
  const {
    isLoading,
    data,
    error,
    safeAreaInsets,
    callServerTool,
    sendChatMessage,
    updateModelContext,
    setData,
    setError,
  } = useStockroomApp<ListOrdersPayload>("orders-table");

  const [statusFilter, setStatusFilter] = useState<"" | OrderStatus>("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [busy, setBusy] = useState(false);

  // Cursor history stack for Previous/Next keyset pagination (null = first page).
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [pageIndex, setPageIndex] = useState(0);

  // Inline expanded order details loaded on demand via `get_order`.
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const [detailsById, setDetailsById] = useState<Record<string, OrderDetailPayload>>({});
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    setStatusFilter(data.filters.status ?? "");
    setFromDate(data.filters.fromDate ?? "");
    setToDate(data.filters.toDate ?? "");
  }, [data?.filters.status, data?.filters.fromDate, data?.filters.toDate]);

  async function fetchOrdersPage(options: {
    status: "" | OrderStatus;
    from: string;
    to: string;
    cursor: string | null;
    nextPageIndex: number;
    nextStack: Array<string | null>;
  }): Promise<void> {
    setBusy(true);
    setError(null);
    setExpandedOrderId(null);
    setDetailError(null);

    const args: Record<string, unknown> = {
      limit: data?.pageSize ?? 10,
    };
    if (options.status) args.status = options.status;
    if (options.from) args.fromDate = options.from;
    if (options.to) args.toDate = options.to;
    if (data?.filters.customerId) args.customerId = data.filters.customerId;
    if (data?.filters.productId) args.productId = data.filters.productId;
    if (options.cursor) args.cursor = options.cursor;

    try {
      const result = await callServerTool("list_orders", args);
      if (result.isError) {
        setError(extractErrorMessage(result));
        return;
      }
      const nextPayload = extractStructuredPayload<ListOrdersPayload>(result);
      if (!nextPayload) {
        setError("Server returned an unexpected orders response.");
        return;
      }
      setData(nextPayload);
      setCursorStack(options.nextStack);
      setPageIndex(options.nextPageIndex);

      const filterSummary = [
        options.status ? `status=${options.status}` : "all statuses",
        options.from ? `from=${options.from}` : null,
        options.to ? `to=${options.to}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      void updateModelContext(
        `OrdersTable is showing page ${options.nextPageIndex + 1} (${nextPayload.returnedCount} orders; ${filterSummary}).`
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load orders.");
    } finally {
      setBusy(false);
    }
  }

  function handleApplyFilters(e: React.FormEvent): void {
    e.preventDefault();
    void fetchOrdersPage({
      status: statusFilter,
      from: fromDate,
      to: toDate,
      cursor: null,
      nextPageIndex: 0,
      nextStack: [null],
    });
  }

  function handleResetFilters(): void {
    setStatusFilter("");
    setFromDate("");
    setToDate("");
    void fetchOrdersPage({
      status: "",
      from: "",
      to: "",
      cursor: null,
      nextPageIndex: 0,
      nextStack: [null],
    });
  }

  function handleNextPage(): void {
    if (!data?.hasMore || !data.nextCursor) return;
    const nextIdx = pageIndex + 1;
    const nextStack = cursorStack.slice(0, nextIdx);
    nextStack.push(data.nextCursor);
    void fetchOrdersPage({
      status: statusFilter,
      from: fromDate,
      to: toDate,
      cursor: data.nextCursor,
      nextPageIndex: nextIdx,
      nextStack,
    });
  }

  function handlePrevPage(): void {
    if (pageIndex <= 0) return;
    const prevIdx = pageIndex - 1;
    const prevCursor = cursorStack[prevIdx] ?? null;
    void fetchOrdersPage({
      status: statusFilter,
      from: fromDate,
      to: toDate,
      cursor: prevCursor,
      nextPageIndex: prevIdx,
      nextStack: cursorStack,
    });
  }

  async function handleToggleOrderDetail(orderId: string): Promise<void> {
    if (expandedOrderId === orderId) {
      setExpandedOrderId(null);
      setDetailError(null);
      return;
    }

    setExpandedOrderId(orderId);
    setDetailError(null);

    if (detailsById[orderId]) return;

    setDetailLoadingId(orderId);
    try {
      const result = await callServerTool("get_order", { orderId });
      if (result.isError) {
        setDetailError(extractErrorMessage(result));
        return;
      }
      const detail = extractStructuredPayload<OrderDetailPayload>(result);
      if (!detail) {
        setDetailError("Could not read order line items from server response.");
        return;
      }
      setDetailsById((prev) => ({ ...prev, [orderId]: detail }));
    } catch (err: unknown) {
      setDetailError(err instanceof Error ? err.message : "Failed to load order details.");
    } finally {
      setDetailLoadingId(null);
    }
  }

  const shellStyle: React.CSSProperties = {
    paddingTop: 14 + safeAreaInsets.top,
    paddingRight: 14 + safeAreaInsets.right,
    paddingBottom: 14 + safeAreaInsets.bottom,
    paddingLeft: 14 + safeAreaInsets.left,
  };

  return (
    <main className="sr-shell" style={shellStyle} aria-label="Company orders table">
      <header className="sr-header">
        <div>
          <h1 className="sr-title">Company Orders</h1>
          <p className="sr-subtitle">
            {data
              ? `Showing ${data.returnedCount} order${data.returnedCount === 1 ? "" : "s"} · Page ${pageIndex + 1} · Page total ${formatMoney(data.pageTotal)}`
              : "Loading your company's orders..."}
          </p>
        </div>
        <button
          type="button"
          className="sr-btn sr-btn-primary sr-btn-sm"
          onClick={() =>
            void sendChatMessage("Open the order entry form so I can create a new order.")
          }
        >
          + New Order
        </button>
      </header>

      <form className="sr-toolbar" onSubmit={handleApplyFilters} aria-label="Filter orders">
        <div className="sr-field">
          <label className="sr-label" htmlFor="sr-status-filter">
            Status
          </label>
          <select
            id="sr-status-filter"
            className="sr-select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "" | OrderStatus)}
            disabled={busy}
          >
            {STATUS_OPTIONS.map((opt) => (
              <option key={opt.value || "all"} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="sr-field">
          <label className="sr-label" htmlFor="sr-from-date">
            From date
          </label>
          <input
            id="sr-from-date"
            type="date"
            className="sr-input"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            disabled={busy}
          />
        </div>

        <div className="sr-field">
          <label className="sr-label" htmlFor="sr-to-date">
            To date
          </label>
          <input
            id="sr-to-date"
            type="date"
            className="sr-input"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            disabled={busy}
          />
        </div>

        <button type="submit" className="sr-btn sr-btn-primary" disabled={busy}>
          {busy ? "Loading..." : "Apply"}
        </button>

        {(statusFilter || fromDate || toDate) && (
          <button
            type="button"
            className="sr-btn"
            onClick={handleResetFilters}
            disabled={busy}
          >
            Reset
          </button>
        )}
      </form>

      {error && (
        <div className="sr-alert sr-alert-error" role="alert">
          {error}
        </div>
      )}

      {data?.truncated && (
        <div className="sr-alert sr-alert-info" role="status">
          Showing a trimmed set of rows ({data.omittedCount ?? 0} omitted) to stay within the chat
          payload budget. Narrow the date range or status filter for full detail.
        </div>
      )}

      <section className="sr-card" aria-live="polite">
        {isLoading && !data ? (
          <div className="sr-card-pad" aria-busy="true">
            <div className="sr-skeleton" style={{ width: "45%" }} />
            <div className="sr-skeleton" style={{ width: "100%" }} />
            <div className="sr-skeleton" style={{ width: "92%" }} />
            <div className="sr-skeleton" style={{ width: "86%" }} />
          </div>
        ) : !data || data.orders.length === 0 ? (
          <div className="sr-empty">
            No orders match the current filters for your company.
          </div>
        ) : (
          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th scope="col">Order</th>
                  <th scope="col">Date</th>
                  <th scope="col">Customer</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="sr-num">
                    Units
                  </th>
                  <th scope="col" className="sr-num">
                    Total
                  </th>
                  <th scope="col">Items</th>
                </tr>
              </thead>
              <tbody>
                {data.orders.map((order) => {
                  const isExpanded = expandedOrderId === order.orderId;
                  const detail = detailsById[order.orderId];
                  const loadingThis = detailLoadingId === order.orderId;

                  return (
                    <React.Fragment key={order.orderId}>
                      <tr>
                        <td className="sr-mono">{order.orderId}</td>
                        <td className="sr-mono">{order.orderDate}</td>
                        <td>
                          <div>{order.customerName}</div>
                          <div className="sr-subtitle">
                            {order.city} · {order.customerId}
                          </div>
                        </td>
                        <td>
                          <span className={`sr-badge sr-badge-${order.status}`}>
                            <span className="sr-badge-dot" aria-hidden="true" />
                            <span>{formatStatusLabel(order.status)}</span>
                          </span>
                        </td>
                        <td className="sr-num">{formatInteger(order.totalUnits)}</td>
                        <td className="sr-num">{formatMoney(order.orderTotal)}</td>
                        <td>
                          <button
                            type="button"
                            className="sr-btn sr-btn-sm"
                            aria-expanded={isExpanded}
                            onClick={() => void handleToggleOrderDetail(order.orderId)}
                          >
                            {isExpanded ? "Hide" : `View (${order.lineCount})`}
                          </button>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr>
                          <td colSpan={7} style={{ padding: 0 }}>
                            <div className="sr-detail-box">
                              {loadingThis ? (
                                <p className="sr-subtitle">Loading line items...</p>
                              ) : detailError ? (
                                <div className="sr-alert sr-alert-error" role="alert">
                                  {detailError}
                                </div>
                              ) : detail ? (
                                <>
                                  <div className="sr-header" style={{ marginBottom: 8 }}>
                                    <strong>
                                      Line items for {detail.orderId} ({detail.customerName})
                                    </strong>
                                    <button
                                      type="button"
                                      className="sr-btn sr-btn-sm sr-btn-ghost"
                                      onClick={() =>
                                        void sendChatMessage(
                                          `Summarize order ${detail.orderId} for ${detail.customerName}.`
                                        )
                                      }
                                    >
                                      Ask in chat
                                    </button>
                                  </div>
                                  <table className="sr-table">
                                    <thead>
                                      <tr>
                                        <th scope="col">Product</th>
                                        <th scope="col" className="sr-num">
                                          Qty
                                        </th>
                                        <th scope="col" className="sr-num">
                                          Unit Price
                                        </th>
                                        <th scope="col" className="sr-num">
                                          Line Total
                                        </th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {detail.items.map((item) => (
                                        <tr key={item.productId}>
                                          <td>
                                            {item.productName}{" "}
                                            <span className="sr-mono sr-subtitle">
                                              ({item.productId})
                                            </span>
                                          </td>
                                          <td className="sr-num">{formatInteger(item.quantity)}</td>
                                          <td className="sr-num">{formatMoney(item.unitPrice)}</td>
                                          <td className="sr-num">{formatMoney(item.lineTotal)}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {data && (
        <footer className="sr-footer">
          <span>
            Page {pageIndex + 1} · {data.returnedCount} shown
            {data.hasMore ? " (more available)" : " (end of results)"}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="sr-btn sr-btn-sm"
              onClick={handlePrevPage}
              disabled={busy || pageIndex === 0}
            >
              Previous page
            </button>
            <button
              type="button"
              className="sr-btn sr-btn-sm"
              onClick={handleNextPage}
              disabled={busy || !data.hasMore || !data.nextCursor}
            >
              Next page
            </button>
          </div>
        </footer>
      )}
    </main>
  );
}
