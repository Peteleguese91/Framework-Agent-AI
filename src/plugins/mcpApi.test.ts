import { describe, expect, it } from "vitest";
import { mcpConfigSchema } from "./mcpApi";
describe("MCP config", () => { it("allows HTTPS and loopback only", () => {
  expect(mcpConfigSchema.safeParse({ endpoint: "https://plugins.example/mcp" }).success).toBe(true);
  expect(mcpConfigSchema.safeParse({ endpoint: "http://127.0.0.1:3000/mcp" }).success).toBe(true);
  expect(mcpConfigSchema.safeParse({ endpoint: "http://plugins.example/mcp" }).success).toBe(false);
}); });
