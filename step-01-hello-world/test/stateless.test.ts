/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";

function parseSseJson(body: string) {
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) throw new Error(`No SSE data line in: ${body}`);
  return JSON.parse(dataLine.slice("data: ".length));
}

describe("stateless server", () => {
  it("handles 20 concurrent greet calls with different names correctly", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);

    const responses = await Promise.all(
      names.map(
        (name) =>
          SELF.fetch("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Host: "localhost",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: name,
              method: "tools/call",
              params: { name: "greet", arguments: { name } },
            }),
          })
      )
    );

    for (let i = 0; i < responses.length; i++) {
      const response = responses[i];
      expect(response).toBeDefined();
      if (!response) throw new Error("missing response");
      expect(response.status).toBe(200);
      const body = await response.text();
      const parsed = parseSseJson(body) as {
        id?: string;
        result?: { content?: Array<{ type: string; text: string }> };
      };
      expect(parsed.id).toBe(names[i]);
      expect(parsed.result?.content?.[0]?.text).toContain(names[i]);
    }
  });
});
