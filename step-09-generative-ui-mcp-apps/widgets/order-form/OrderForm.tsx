import React, { useEffect, useMemo, useState } from "react";
import {
  extractErrorMessage,
  extractStructuredPayload,
  formatInteger,
  formatMoney,
  formatStatusLabel,
  toNumber,
} from "../shared/format";
import type {
  CreatableOrderStatus,
  OrderDetailPayload,
  OrderFormCatalogPayload,
} from "../shared/types";
import { useStockroomApp } from "../shared/useStockroomApp";

interface DraftLine {
  id: number;
  productId: string;
  quantity: string;
}

const STATUS_CHOICES: readonly { value: CreatableOrderStatus; label: string }[] = [
  { value: "pending", label: "Pending" },
  { value: "completed", label: "Completed" },
  { value: "shipped", label: "Shipped" },
];

export function OrderForm(): React.ReactElement {
  const {
    isLoading,
    data,
    error,
    safeAreaInsets,
    callServerTool,
    sendChatMessage,
    updateModelContext,
  } = useStockroomApp<OrderFormCatalogPayload>("order-form");

  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [status, setStatus] = useState<CreatableOrderStatus>("pending");
  const [lines, setLines] = useState<DraftLine[]>([{ id: 1, productId: "", quantity: "1" }]);
  const [nextLineId, setNextLineId] = useState(2);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createdOrder, setCreatedOrder] = useState<OrderDetailPayload | null>(null);

  useEffect(() => {
    if (!data) return;
    const defaultCustomer =
      (data.prefill.customerId &&
      data.customers.some((c) => c.customerId === data.prefill.customerId)
        ? data.prefill.customerId
        : data.customers[0]?.customerId) ?? "";
    const defaultProduct =
      (data.prefill.productId &&
      data.products.some((p) => p.productId === data.prefill.productId)
        ? data.prefill.productId
        : data.products[0]?.productId) ?? "";

    setCustomerId(defaultCustomer);
    setOrderDate(data.prefill.orderDate ?? data.todayUtc);
    setStatus(data.prefill.status ?? "pending");
    setLines([
      {
        id: 1,
        productId: defaultProduct,
        quantity: String(data.prefill.quantity ?? 1),
      },
    ]);
    setNextLineId(2);
    setFormError(null);
    setCreatedOrder(null);
  }, [data]);

  const productById = useMemo(() => {
    const map = new Map<string, { name: string; catalogPrice: number }>();
    for (const product of data?.products ?? []) {
      map.set(product.productId, {
        name: product.name,
        catalogPrice: toNumber(product.catalogPrice),
      });
    }
    return map;
  }, [data?.products]);

  const estimatedTotal = useMemo(() => {
    return lines.reduce((sum, line) => {
      const prod = productById.get(line.productId);
      const qty = Math.max(0, Math.trunc(Number(line.quantity) || 0));
      return sum + (prod ? prod.catalogPrice * qty : 0);
    }, 0);
  }, [lines, productById]);

  function handleAddLine(): void {
    const usedIds = new Set(lines.map((l) => l.productId));
    const nextAvailable =
      data?.products.find((p) => !usedIds.has(p.productId))?.productId ??
      data?.products[0]?.productId ??
      "";
    setLines((prev) => [...prev, { id: nextLineId, productId: nextAvailable, quantity: "1" }]);
    setNextLineId((n) => n + 1);
    setFormError(null);
  }

  function handleRemoveLine(id: number): void {
    if (lines.length <= 1) return;
    setLines((prev) => prev.filter((l) => l.id !== id));
    setFormError(null);
  }

  function handleLineChange(id: number, field: "productId" | "quantity", value: string): void {
    setLines((prev) => prev.map((l) => (l.id === id ? { ...l, [field]: value } : l)));
    setFormError(null);
  }

  function validateDraft(): { items: Array<{ productId: string; quantity: number }> } | null {
    if (!customerId) {
      setFormError("Select a customer before creating the order.");
      return null;
    }
    if (lines.length === 0) {
      setFormError("Add at least one product line item.");
      return null;
    }

    const seen = new Set<string>();
    const items: Array<{ productId: string; quantity: number }> = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || !line.productId) {
        setFormError(`Choose a product on line ${i + 1}.`);
        return null;
      }
      if (seen.has(line.productId)) {
        setFormError(
          `Product ${line.productId} appears more than once. Combine quantities into one line.`
        );
        return null;
      }
      seen.add(line.productId);

      const qty = Number(line.quantity);
      if (!Number.isInteger(qty) || qty < 1 || qty > 10_000) {
        setFormError(`Quantity on line ${i + 1} must be a whole number between 1 and 10,000.`);
        return null;
      }
      items.push({ productId: line.productId, quantity: qty });
    }

    return { items };
  }

  async function handleSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setFormError(null);

    const validated = validateDraft();
    if (!validated) return;

    setSubmitting(true);
    try {
      // Widget -> host -> MCP server callback: host executes `create_order` as the
      // signed-in user so the server re-checks JWT, company role, and Postgres RLS.
      const args: Record<string, unknown> = {
        customerId,
        status,
        items: validated.items,
      };
      if (orderDate) args.orderDate = orderDate;

      const result = await callServerTool("create_order", args);
      if (result.isError) {
        setFormError(extractErrorMessage(result));
        return;
      }

      const order = extractStructuredPayload<OrderDetailPayload>(result);
      if (!order) {
        setFormError("Order was submitted, but the server returned an unexpected confirmation.");
        return;
      }

      setCreatedOrder(order);
      void updateModelContext(
        `User created order ${order.orderId} for ${order.customerName} (${order.customerId}), total ${order.orderTotal}, status ${order.status}.`
      );
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : "Could not create order.");
    } finally {
      setSubmitting(false);
    }
  }

  function handleResetForNewOrder(): void {
    setCreatedOrder(null);
    setFormError(null);
    if (!data) return;
    setOrderDate(data.todayUtc);
    setStatus("pending");
    setLines([{ id: nextLineId, productId: data.products[0]?.productId ?? "", quantity: "1" }]);
    setNextLineId((n) => n + 1);
  }

  const shellStyle: React.CSSProperties = {
    paddingTop: 14 + safeAreaInsets.top,
    paddingRight: 14 + safeAreaInsets.right,
    paddingBottom: 14 + safeAreaInsets.bottom,
    paddingLeft: 14 + safeAreaInsets.left,
  };

  return (
    <main className="sr-shell" style={shellStyle} aria-label="Create sales order form">
      <header className="sr-header">
        <div>
          <h1 className="sr-title">New Sales Order</h1>
          <p className="sr-subtitle">
            Unit prices are snapshotted from your company's current server catalog on submit.
          </p>
        </div>
      </header>

      {error && (
        <div className="sr-alert sr-alert-error" role="alert">
          {error}
        </div>
      )}

      {isLoading && !data ? (
        <section className="sr-card sr-card-pad" aria-busy="true">
          <div className="sr-skeleton" style={{ width: "50%" }} />
          <div className="sr-skeleton" style={{ height: 34 }} />
          <div className="sr-skeleton" style={{ height: 34 }} />
        </section>
      ) : !data ? (
        <section className="sr-card sr-card-pad">
          <div className="sr-empty">Could not load your company's customer and product catalog.</div>
        </section>
      ) : data.customers.length === 0 || data.products.length === 0 ? (
        <section className="sr-card sr-card-pad">
          <div className="sr-empty">
            Your company needs at least one customer and one product before creating an order.
          </div>
        </section>
      ) : createdOrder ? (
        <section className="sr-card sr-card-pad" aria-live="polite">
          <div className="sr-alert sr-alert-success" role="status" style={{ marginBottom: 12 }}>
            Order <strong className="sr-mono">{createdOrder.orderId}</strong> created for{" "}
            <strong>{createdOrder.customerName}</strong> ({formatStatusLabel(createdOrder.status)})
            · Total <strong>{formatMoney(createdOrder.orderTotal)}</strong>.
          </div>

          <div className="sr-table-wrap">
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
                {createdOrder.items.map((item) => (
                  <tr key={item.productId}>
                    <td>
                      {item.productName}{" "}
                      <span className="sr-mono sr-subtitle">({item.productId})</span>
                    </td>
                    <td className="sr-num">{formatInteger(item.quantity)}</td>
                    <td className="sr-num">{formatMoney(item.unitPrice)}</td>
                    <td className="sr-num">{formatMoney(item.lineTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="sr-footer" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="sr-btn"
              onClick={handleResetForNewOrder}
            >
              Create another order
            </button>
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              onClick={() =>
                void sendChatMessage(
                  `I just created order ${createdOrder.orderId} for ${createdOrder.customerName} totaling ${createdOrder.orderTotal}. Show the updated orders list.`
                )
              }
            >
              View in orders list
            </button>
          </div>
        </section>
      ) : (
        <form className="sr-card sr-card-pad" onSubmit={handleSubmit} noValidate>
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
              <div className="sr-field sr-field-grow">
                <label className="sr-label" htmlFor="sr-order-customer">
                  Customer
                </label>
                <select
                  id="sr-order-customer"
                  className="sr-select"
                  value={customerId}
                  onChange={(e) => setCustomerId(e.target.value)}
                  disabled={submitting}
                  required
                >
                  {data.customers.map((c) => (
                    <option key={c.customerId} value={c.customerId}>
                      {c.name} ({c.city}) — {c.customerId}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sr-field">
                <label className="sr-label" htmlFor="sr-order-date">
                  Order date
                </label>
                <input
                  id="sr-order-date"
                  type="date"
                  className="sr-input"
                  value={orderDate}
                  onChange={(e) => setOrderDate(e.target.value)}
                  disabled={submitting}
                />
              </div>

              <div className="sr-field">
                <label className="sr-label" htmlFor="sr-order-status">
                  Status
                </label>
                <select
                  id="sr-order-status"
                  className="sr-select"
                  value={status}
                  onChange={(e) => setStatus(e.target.value as CreatableOrderStatus)}
                  disabled={submitting}
                >
                  {STATUS_CHOICES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <fieldset
              style={{
                border: "1px solid var(--sr-border)",
                borderRadius: "var(--sr-radius-sm)",
                padding: 10,
                margin: 0,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <legend className="sr-label" style={{ padding: "0 4px" }}>
                Line Items
              </legend>

              {lines.map((line, index) => {
                const prod = productById.get(line.productId);
                const qty = Math.max(0, Math.trunc(Number(line.quantity) || 0));
                const lineSubtotal = prod ? prod.catalogPrice * qty : 0;

                return (
                  <div key={line.id} className="sr-line-row">
                    <select
                      aria-label={`Product for line ${index + 1}`}
                      className="sr-select"
                      value={line.productId}
                      onChange={(e) => handleLineChange(line.id, "productId", e.target.value)}
                      disabled={submitting}
                    >
                      {data.products.map((p) => (
                        <option key={p.productId} value={p.productId}>
                          {p.name} ({p.productId}) — {formatMoney(p.catalogPrice)}
                        </option>
                      ))}
                    </select>

                    <input
                      aria-label={`Quantity for line ${index + 1}`}
                      type="number"
                      min={1}
                      max={10000}
                      step={1}
                      className="sr-input sr-num"
                      value={line.quantity}
                      onChange={(e) => handleLineChange(line.id, "quantity", e.target.value)}
                      disabled={submitting}
                    />

                    <div className="sr-num sr-line-subtotal" style={{ fontWeight: 600 }}>
                      {formatMoney(lineSubtotal)}
                    </div>

                    <button
                      type="button"
                      className="sr-btn sr-btn-sm"
                      onClick={() => handleRemoveLine(line.id)}
                      disabled={submitting || lines.length <= 1}
                      aria-label={`Remove line ${index + 1}`}
                    >
                      Remove
                    </button>
                  </div>
                );
              })}

              <div>
                <button
                  type="button"
                  className="sr-btn sr-btn-sm"
                  onClick={handleAddLine}
                  disabled={submitting || lines.length >= Math.min(50, data.products.length)}
                >
                  + Add line item
                </button>
              </div>
            </fieldset>

            {formError && (
              <div className="sr-alert sr-alert-error" role="alert">
                {formError}
              </div>
            )}

            <div className="sr-footer">
              <div>
                Estimated total: <strong>{formatMoney(estimatedTotal)}</strong>
              </div>
              <button
                type="submit"
                className="sr-btn sr-btn-primary"
                disabled={submitting}
              >
                {submitting ? "Creating order..." : "Create Order"}
              </button>
            </div>
          </div>
        </form>
      )}
    </main>
  );
}
