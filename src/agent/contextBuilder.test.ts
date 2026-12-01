import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolCall } from "../models/types";
import { ContextBuilder, estimateMessageTokens, estimateTokens } from "./contextBuilder";

const toolCall = (id: string): ToolCall => ({ id, type: "function", function: { name: "read", arguments: {} } });
const message = (role: ChatMessage["role"], content: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ role, content, toolCalls: [], ...extra });

describe("ContextBuilder compaction", () => {
  it("keeps assistant tool calls and matching observations together", () => {
    const assistant = message("assistant", "", { toolCalls: [toolCall("a"), toolCall("b")] });
    const first = message("tool", "first", { toolCallId: "a", name: "read" });
    const second = message("tool", "second", { toolCallId: "b", name: "read" });
    const result = new ContextBuilder().compact([
      message("system", "rules"), message("user", "goal"),
      message("assistant", "old ".repeat(1_000)), assistant, first, second,
    ], 80);
    expect(result).toContain(assistant); expect(result).toContain(first); expect(result).toContain(second);
  });

  it("deduplicates systems and remains stable across repeated compactions", () => {
    const system = message("system", "rules");
    const builder = new ContextBuilder();
    const once = builder.compact([system, system, message("user", "goal"), message("assistant", "answer")], 100);
    const twice = builder.compact(once, 80);
    expect(twice.filter((item) => item.role === "system" && item.content === "rules")).toHaveLength(1);
    expect(twice.filter((item) => typeof item.content === "string" && item.content.includes("Earlier conversation turns were compacted"))).toHaveLength(1);
    expect(twice.filter((item) => item.role === "user" && item.content === "goal")).toHaveLength(1);
  });

  it("uses a conservative content-sensitive token estimate", () => {
    expect(estimateMessageTokens(message("user", "x".repeat(300)))).toBeGreaterThan(100);
    expect(estimateMessageTokens(message("user", "short"))).toBeLessThan(50);
    expect(estimateTokens([message("user", "short")])).toBe(new ContextBuilder().estimateTokens([message("user", "short")]));
  });
});
