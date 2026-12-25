/**
 * Shared React hook bridging Stockroom widgets to any standard MCP Apps host
 * (Claude web, Claude Desktop, ChatGPT, Goose, VS Code) using ONLY the standard
 * `@modelcontextprotocol/ext-apps` API — zero client-specific APIs.
 *
 * Also supports the local-dev-only `/widget-preview/<name>` harness when
 * `window.__STOCKROOM_PREVIEW__` is injected in local `wrangler dev`.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { extractErrorMessage, extractStructuredPayload, type ToolResultLike } from "./format";

export interface PreviewBridge {
  initialTheme?: "light" | "dark";
  initialResult?: ToolResultLike;
  initialInput?: Record<string, unknown>;
  callServerTool?: (params: {
    name: string;
    arguments?: Record<string, unknown>;
  }) => Promise<ToolResultLike>;
  sendMessage?: (msg: { role: "user"; content: Array<{ type: "text"; text: string }> }) => Promise<void>;
  updateModelContext?: (ctx: { content: Array<{ type: "text"; text: string }> }) => Promise<void>;
}

declare global {
  interface Window {
    __STOCKROOM_PREVIEW__?: PreviewBridge;
  }
}

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface StockroomAppState<T> {
  isConnected: boolean;
  isLoading: boolean;
  data: T | null;
  error: string | null;
  toolInput: Record<string, unknown> | null;
  theme: "light" | "dark";
  safeAreaInsets: SafeAreaInsets;
  callServerTool: (
    name: string,
    args: Record<string, unknown>
  ) => Promise<ToolResultLike>;
  sendChatMessage: (text: string) => Promise<void>;
  updateModelContext: (text: string) => Promise<void>;
  setData: (next: T | null) => void;
  setError: (next: string | null) => void;
}

const ZERO_INSETS: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

function applyHostContextToDocument(
  ctx: McpUiHostContext | undefined,
  onTheme: (t: "light" | "dark") => void,
  onInsets: (insets: SafeAreaInsets) => void
): void {
  if (!ctx) return;

  if (ctx.theme === "dark" || ctx.theme === "light") {
    applyDocumentTheme(ctx.theme);
    document.documentElement.classList.toggle("dark", ctx.theme === "dark");
    onTheme(ctx.theme);
  }

  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }

  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }

  if (ctx.safeAreaInsets) {
    onInsets({
      top: ctx.safeAreaInsets.top ?? 0,
      right: ctx.safeAreaInsets.right ?? 0,
      bottom: ctx.safeAreaInsets.bottom ?? 0,
      left: ctx.safeAreaInsets.left ?? 0,
    });
  }
}

export function useStockroomApp<T>(widgetName: string): StockroomAppState<T> {
  const appRef = useRef<App | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [safeAreaInsets, setSafeAreaInsets] = useState<SafeAreaInsets>(ZERO_INSETS);

  useEffect(() => {
    let active = true;

    // Local-only preview harness (injected only by /widget-preview/<name> on localhost).
    const preview = window.__STOCKROOM_PREVIEW__;
    if (preview) {
      const previewTheme = preview.initialTheme ?? "light";
      applyDocumentTheme(previewTheme);
      document.documentElement.classList.toggle("dark", previewTheme === "dark");
      setTheme(previewTheme);
      if (preview.initialInput) setToolInput(preview.initialInput);
      if (preview.initialResult) {
        if (preview.initialResult.isError) {
          setError(extractErrorMessage(preview.initialResult));
        } else {
          setData(extractStructuredPayload<T>(preview.initialResult));
        }
      }
      setIsConnected(true);
      setIsLoading(false);
      return () => {
        active = false;
      };
    }

    const app = new App(
      { name: `stockroom-${widgetName}`, version: "0.1.0" },
      {},
      { autoResize: true }
    );
    appRef.current = app;

    // Register ALL host -> widget handlers BEFORE calling `app.connect()`.
    app.ontoolinput = (params) => {
      if (!active) return;
      if (params?.arguments && typeof params.arguments === "object") {
        setToolInput(params.arguments as Record<string, unknown>);
      }
      setIsLoading(true);
      setError(null);
    };

    app.ontoolresult = (result) => {
      if (!active) return;
      const normalized = result as unknown as ToolResultLike;
      if (normalized?.isError) {
        setError(extractErrorMessage(normalized));
        setIsLoading(false);
        return;
      }
      const parsed = extractStructuredPayload<T>(normalized);
      if (parsed) {
        setData(parsed);
        setError(null);
      } else {
        setError("Received a tool result without structured widget data.");
      }
      setIsLoading(false);
    };

    app.ontoolcancelled = () => {
      if (!active) return;
      setIsLoading(false);
      setError("The tool call was cancelled before completing.");
    };

    app.onhostcontextchanged = (ctx) => {
      if (!active) return;
      applyHostContextToDocument(ctx, setTheme, setSafeAreaInsets);
    };

    app
      .connect()
      .then(() => {
        if (!active) return;
        setIsConnected(true);
        applyHostContextToDocument(app.getHostContext(), setTheme, setSafeAreaInsets);
      })
      .catch((err: unknown) => {
        if (!active) return;
        const msg = err instanceof Error ? err.message : String(err);
        setError(`Could not connect to MCP host: ${msg}`);
        setIsLoading(false);
      });

    return () => {
      active = false;
      appRef.current = null;
    };
  }, [widgetName]);

  const callServerTool = useCallback(
    async (name: string, args: Record<string, unknown>): Promise<ToolResultLike> => {
      const preview = window.__STOCKROOM_PREVIEW__;
      if (preview?.callServerTool) {
        return preview.callServerTool({ name, arguments: args });
      }
      const app = appRef.current;
      if (!app) {
        return {
          isError: true,
          content: [{ type: "text", text: "Widget is not connected to the MCP host yet." }],
        };
      }
      const result = await app.callServerTool({ name, arguments: args });
      return result as unknown as ToolResultLike;
    },
    []
  );

  const sendChatMessage = useCallback(async (text: string): Promise<void> => {
    const preview = window.__STOCKROOM_PREVIEW__;
    if (preview?.sendMessage) {
      await preview.sendMessage({ role: "user", content: [{ type: "text", text }] });
      return;
    }
    const app = appRef.current;
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
  }, []);

  const updateModelContext = useCallback(async (text: string): Promise<void> => {
    const preview = window.__STOCKROOM_PREVIEW__;
    if (preview?.updateModelContext) {
      await preview.updateModelContext({ content: [{ type: "text", text }] });
      return;
    }
    const app = appRef.current;
    if (!app) return;
    await app.updateModelContext({
      content: [{ type: "text", text }],
    });
  }, []);

  return {
    isConnected,
    isLoading,
    data,
    error,
    toolInput,
    theme,
    safeAreaInsets,
    callServerTool,
    sendChatMessage,
    updateModelContext,
    setData,
    setError,
  };
}
