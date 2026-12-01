import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ModelProvider } from "../models/provider";
import { modelApi } from "../models/modelApi";
import { normalizeModelError, type ChatMessage, type ProviderSettings, type ToolCall, type ToolDefinition } from "../models/types";
import type { AgentTurnResult } from "./types";

interface CompleteEvent { requestId: string; content: string; toolCalls: ToolCall[] }
interface ErrorEvent { requestId: string; error: unknown }

export interface ModelTurnRunner {
  run(messages: ChatMessage[], tools: ToolDefinition[]): Promise<AgentTurnResult>;
  cancel(): Promise<void>;
}

export class ProviderTurnRunner implements ModelTurnRunner {
  private activeRequestId: string | null = null;
  constructor(private readonly provider: ModelProvider, private readonly settings: ProviderSettings) {}

  async run(messages: ChatMessage[], tools: ToolDefinition[]): Promise<AgentTurnResult> {
    if (!this.provider.supportsStreaming(this.settings)) {
      const response = await this.provider.chat(this.settings, { messages, tools, toolChoice: tools.length ? "auto" : "none" });
      return { message: response.message, toolCalls: response.message.toolCalls };
    }
    let expected: string | null = null;
    let earlyComplete: CompleteEvent | null = null;
    let earlyError: ErrorEvent | null = null;
    const unlisteners: UnlistenFn[] = [];
    try {
      const result = new Promise<AgentTurnResult>((resolve, reject) => {
        void listen<CompleteEvent>("model-stream-complete", ({ payload }) => {
          if (expected === null) { earlyComplete = payload; return; }
          if (payload.requestId !== expected) return;
          resolve({ message: { role: "assistant", content: payload.content, toolCalls: payload.toolCalls }, toolCalls: payload.toolCalls });
        }).then((unlisten) => unlisteners.push(unlisten), reject);
        void listen<ErrorEvent>("model-stream-error", ({ payload }) => {
          if (expected === null) { earlyError = payload; return; }
          if (payload.requestId !== expected) return;
          reject(normalizeModelError(payload.error));
        }).then((unlisten) => unlisteners.push(unlisten), reject);
      });
      expected = await this.provider.streamChat(this.settings, { messages, tools, toolChoice: "auto" });
      this.activeRequestId = expected;
      const bufferedError = earlyError as ErrorEvent | null;
      const bufferedComplete = earlyComplete as CompleteEvent | null;
      if (bufferedError?.requestId === expected) throw normalizeModelError(bufferedError.error);
      if (bufferedComplete?.requestId === expected) {
        return { message: { role: "assistant", content: bufferedComplete.content, toolCalls: bufferedComplete.toolCalls }, toolCalls: bufferedComplete.toolCalls };
      }
      return await result;
    } finally {
      this.activeRequestId = null;
      unlisteners.forEach((unlisten) => unlisten());
    }
  }

  async cancel(): Promise<void> {
    if (!this.activeRequestId) return;
    await modelApi.cancel(this.activeRequestId);
  }
}
