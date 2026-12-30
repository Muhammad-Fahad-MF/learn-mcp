import React, { useEffect, useMemo, useState } from "react";
import {
  extractErrorMessage,
  extractStructuredPayload,
  formatInteger,
  formatMoney,
  toNumber,
} from "../shared/format";
import type { SalesSummaryPayload, SummaryGroupBy } from "../shared/types";
import { useStockroomApp } from "../shared/useStockroomApp";

interface ChartDatum {
  key: string;
  label: string;
  sublabel: string;
  value: number;
  orderCount: number;
  units: number;
  filterId?: string;
}

const GROUP_OPTIONS: readonly { value: SummaryGroupBy; label: string }[] = [
  { value: "month", label: "By Month" },
  { value: "product", label: "By Product" },
  { value: "customer", label: "By Customer" },
];

function normalizeRows(data: SalesSummaryPayload): ChartDatum[] {
  return data.rows.map((row, idx) => {
    if (data.groupBy === "month") {
      const month = String(row.month ?? `Month ${idx + 1}`);
      return {
        key: month,
        label: month,
        sublabel: `${formatInteger(row.order_count)} orders · ${formatInteger(row.units_sold)} units`,
        value: toNumber(row.revenue),
        orderCount: Math.trunc(toNumber(row.order_count)),
        units: Math.trunc(toNumber(row.units_sold)),
      };
    }

    if (data.groupBy === "product") {
      const id = String(row.product_id ?? `P-${idx + 1}`);
      const name = String(row.product_name ?? id);
      const category = row.category_name ? String(row.category_name) : "";
      return {
        key: id,
        label: name,
        sublabel: category ? `${id} · ${category}` : id,
        value: toNumber(row.revenue),
        orderCount: Math.trunc(toNumber(row.order_count)),
        units: Math.trunc(toNumber(row.units_sold)),
        filterId: id,
      };
    }

    const id = String(row.customer_id ?? `C-${idx + 1}`);
    const name = String(row.customer_name ?? id);
    const city = row.city ? String(row.city) : "";
    return {
      key: id,
      label: name,
      sublabel: city ? `${id} · ${city}` : id,
      value: toNumber(row.total_spend),
      orderCount: Math.trunc(toNumber(row.order_count)),
      units: Math.trunc(toNumber(row.units_bought)),
      filterId: id,
    };
  });
}

function truncateLabel(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export function SalesChart(): React.ReactElement {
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
  } = useStockroomApp<SalesSummaryPayload>("sales-chart");

  const [busy, setBusy] = useState(false);
  const [viewMode, setViewMode] = useState<"chart" | "table">("chart");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const items = useMemo(() => (data ? normalizeRows(data) : []), [data]);
  const maxValue = useMemo(
    () => items.reduce((max, item) => Math.max(max, item.value), 0),
    [items]
  );

  useEffect(() => {
    setSelectedKey(items[0]?.key ?? null);
  }, [data?.groupBy, items.length]);

  const selectedItem = items.find((i) => i.key === selectedKey) ?? items[0] ?? null;

  async function reloadSummary(nextGroupBy: SummaryGroupBy, includeCancelled: boolean): Promise<void> {
    setBusy(true);
    setError(null);
    const args: Record<string, unknown> = {
      groupBy: nextGroupBy,
      includeCancelled,
    };
    if (data?.filters.fromDate) args.fromDate = data.filters.fromDate;
    if (data?.filters.toDate) args.toDate = data.filters.toDate;

    try {
      const result = await callServerTool("get_sales_summary", args);
      if (result.isError) {
        setError(extractErrorMessage(result));
        return;
      }
      const nextPayload = extractStructuredPayload<SalesSummaryPayload>(result);
      if (!nextPayload) {
        setError("Server returned an unexpected sales summary response.");
        return;
      }
      setData(nextPayload);
      void updateModelContext(
        `SalesChart is now grouped by ${nextGroupBy} (includeCancelled=${includeCancelled}, total revenue=${nextPayload.totals.revenue}).`
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to refresh sales summary.");
    } finally {
      setBusy(false);
    }
  }

  const shellStyle: React.CSSProperties = {
    paddingTop: 14 + safeAreaInsets.top,
    paddingRight: 14 + safeAreaInsets.right,
    paddingBottom: 14 + safeAreaInsets.bottom,
    paddingLeft: 14 + safeAreaInsets.left,
  };

  const rangeLabel =
    data?.filters.fromDate || data?.filters.toDate
      ? `${data.filters.fromDate ?? "start"} to ${data.filters.toDate ?? "latest"}`
      : "All dates";

  return (
    <main className="sr-shell" style={shellStyle} aria-label="Company sales chart">
      <header className="sr-header">
        <div>
          <h1 className="sr-title">Sales Summary</h1>
          <p className="sr-subtitle">
            {data
              ? `Grouped by ${data.groupBy} · ${rangeLabel} · ${data.filters.includeCancelled ? "Includes cancelled" : "Excludes cancelled"}`
              : "Loading sales summary..."}
          </p>
        </div>

        <div className="sr-tabs" role="group" aria-label="Display mode">
          <button
            type="button"
            className="sr-tab"
            aria-pressed={viewMode === "chart"}
            onClick={() => setViewMode("chart")}
          >
            Chart
          </button>
          <button
            type="button"
            className="sr-tab"
            aria-pressed={viewMode === "table"}
            onClick={() => setViewMode("table")}
          >
            Table
          </button>
        </div>
      </header>

      {data && (
        <>
          <section className="sr-kpi-grid" aria-label="Sales key figures">
            <div className="sr-kpi">
              <div className="sr-kpi-label">Total Revenue</div>
              <div className="sr-kpi-value">{formatMoney(data.totals.revenue)}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Orders</div>
              <div className="sr-kpi-value">{formatInteger(data.totals.orderCount)}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Units Sold</div>
              <div className="sr-kpi-value">{formatInteger(data.totals.unitsSold)}</div>
            </div>
          </section>

          <div className="sr-toolbar" role="region" aria-label="Chart controls">
            <div className="sr-tabs" role="group" aria-label="Group sales by">
              {GROUP_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className="sr-tab"
                  aria-pressed={data.groupBy === opt.value}
                  disabled={busy}
                  onClick={() => void reloadSummary(opt.value, data.filters.includeCancelled)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <label className="sr-checkbox-row">
              <input
                type="checkbox"
                checked={data.filters.includeCancelled}
                disabled={busy}
                onChange={(e) => void reloadSummary(data.groupBy, e.target.checked)}
              />
              <span>Include cancelled orders</span>
            </label>
          </div>
        </>
      )}

      {error && (
        <div className="sr-alert sr-alert-error" role="alert">
          {error}
        </div>
      )}

      <section className="sr-card sr-card-pad" aria-live="polite">
        {isLoading && !data ? (
          <div aria-busy="true">
            <div className="sr-skeleton" style={{ width: "60%" }} />
            <div className="sr-skeleton" style={{ height: 140 }} />
          </div>
        ) : !data || items.length === 0 ? (
          <div className="sr-empty">No sales data found for the selected date range.</div>
        ) : viewMode === "table" ? (
          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th scope="col">
                    {data.groupBy === "month"
                      ? "Month"
                      : data.groupBy === "product"
                        ? "Product"
                        : "Customer"}
                  </th>
                  <th scope="col" className="sr-num">
                    Orders
                  </th>
                  <th scope="col" className="sr-num">
                    Units
                  </th>
                  <th scope="col" className="sr-num">
                    Revenue
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.key}>
                    <td>
                      <div>{item.label}</div>
                      {data.groupBy !== "month" && (
                        <div className="sr-subtitle">{item.sublabel}</div>
                      )}
                    </td>
                    <td className="sr-num">{formatInteger(item.orderCount)}</td>
                    <td className="sr-num">{formatInteger(item.units)}</td>
                    <td className="sr-num">{formatMoney(item.value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : data.groupBy === "month" ? (
          <MonthlyBarSvg
            items={items}
            maxValue={maxValue}
            selectedKey={selectedItem?.key ?? null}
            onSelect={setSelectedKey}
          />
        ) : (
          <RankedHorizontalBars
            items={items}
            maxValue={maxValue}
            selectedKey={selectedItem?.key ?? null}
            onSelect={setSelectedKey}
          />
        )}

        {selectedItem && viewMode === "chart" && data && (
          <div
            className="sr-footer"
            style={{
              marginTop: 10,
              paddingTop: 10,
              borderTop: "1px solid var(--sr-border)",
            }}
          >
            <div>
              <strong>{selectedItem.label}</strong>: {formatMoney(selectedItem.value)} ·{" "}
              {formatInteger(selectedItem.orderCount)} orders · {formatInteger(selectedItem.units)}{" "}
              units
            </div>
            {selectedItem.filterId && (
              <button
                type="button"
                className="sr-btn sr-btn-sm"
                onClick={() =>
                  void sendChatMessage(
                    data.groupBy === "product"
                      ? `List orders containing product ${selectedItem.filterId} (${selectedItem.label}).`
                      : `List orders for customer ${selectedItem.filterId} (${selectedItem.label}).`
                  )
                }
              >
                Show orders
              </button>
            )}
          </div>
        )}
      </section>
    </main>
  );
}

interface ChartProps {
  items: ChartDatum[];
  maxValue: number;
  selectedKey: string | null;
  onSelect: (key: string) => void;
}

function MonthlyBarSvg({ items, maxValue, selectedKey, onSelect }: ChartProps): React.ReactElement {
  const safeMax = maxValue > 0 ? maxValue : 1;
  const chartHeight = 190;
  const topPad = 22;
  const bottomPad = 32;
  const plotHeight = chartHeight - topPad - bottomPad;
  const barSlot = Math.max(46, Math.min(76, Math.floor(560 / Math.max(items.length, 1))));
  const viewWidth = Math.max(360, items.length * barSlot + 32);

  return (
    <div style={{ width: "100%", overflowX: "auto" }}>
      <svg
        role="img"
        aria-label={`Monthly sales bar chart with ${items.length} months`}
        viewBox={`0 0 ${viewWidth} ${chartHeight}`}
        style={{ width: "100%", height: "auto", minWidth: 320, display: "block" }}
      >
        {[0, 0.5, 1].map((ratio) => {
          const y = topPad + plotHeight * (1 - ratio);
          return (
            <line
              key={ratio}
              x1={12}
              x2={viewWidth - 12}
              y1={y}
              y2={y}
              stroke="var(--sr-border)"
              strokeDasharray={ratio === 0 ? undefined : "3 3"}
            />
          );
        })}

        {items.map((item, idx) => {
          const barHeight = Math.max(4, (item.value / safeMax) * plotHeight);
          const x = 16 + idx * barSlot + barSlot * 0.16;
          const width = barSlot * 0.68;
          const y = topPad + (plotHeight - barHeight);
          const isSelected = item.key === selectedKey;

          return (
            <g
              key={item.key}
              tabIndex={0}
              role="button"
              aria-label={`${item.label}: ${formatMoney(item.value)}`}
              onClick={() => onSelect(item.key)}
              onFocus={() => onSelect(item.key)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(item.key);
                }
              }}
              style={{ cursor: "pointer" }}
            >
              <rect
                x={x}
                y={y}
                width={width}
                height={barHeight}
                rx={5}
                fill="var(--sr-accent)"
                opacity={isSelected ? 1 : 0.72}
              />
              <text
                x={x + width / 2}
                y={y - 6}
                textAnchor="middle"
                fontSize={10.5}
                fill="var(--sr-text-secondary)"
              >
                {formatMoney(item.value)}
              </text>
              <text
                x={x + width / 2}
                y={chartHeight - 10}
                textAnchor="middle"
                fontSize={11}
                fill="var(--sr-text-primary)"
              >
                {item.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function RankedHorizontalBars({
  items,
  maxValue,
  selectedKey,
  onSelect,
}: ChartProps): React.ReactElement {
  const safeMax = maxValue > 0 ? maxValue : 1;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }} role="list">
      {items.map((item) => {
        const pct = Math.max(3, Math.round((item.value / safeMax) * 100));
        const isSelected = item.key === selectedKey;

        return (
          <button
            key={item.key}
            type="button"
            role="listitem"
            onClick={() => onSelect(item.key)}
            style={{
              textAlign: "left",
              width: "100%",
              padding: "8px 10px",
              borderRadius: "var(--sr-radius-sm)",
              border: isSelected
                ? "1px solid var(--sr-accent)"
                : "1px solid var(--sr-border)",
              background: isSelected ? "var(--sr-accent-soft)" : "var(--sr-surface-subtle)",
              color: "var(--sr-text-primary)",
              cursor: "pointer",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 8,
                fontSize: 13,
                marginBottom: 5,
              }}
            >
              <span style={{ fontWeight: 600 }}>{truncateLabel(item.label, 38)}</span>
              <span className="sr-num" style={{ fontWeight: 650 }}>
                {formatMoney(item.value)}
              </span>
            </div>
            <div
              style={{
                height: 8,
                width: "100%",
                borderRadius: 999,
                background: "var(--sr-border)",
                overflow: "hidden",
              }}
              aria-hidden="true"
            >
              <div
                style={{
                  height: "100%",
                  width: `${pct}%`,
                  borderRadius: 999,
                  background: "var(--sr-accent)",
                }}
              />
            </div>
            <div className="sr-subtitle" style={{ marginTop: 4 }}>
              {item.sublabel} · {formatInteger(item.orderCount)} orders ·{" "}
              {formatInteger(item.units)} units
            </div>
          </button>
        );
      })}
    </div>
  );
}
