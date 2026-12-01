import { z } from "zod";

export const modelCapabilitiesSchema = z.object({
  supportsTools: z.boolean(), supportsVision: z.boolean(), supportsStreaming: z.boolean(),
  supportsReasoning: z.boolean(), contextWindow: z.number().int().min(1024), maxOutputTokens: z.number().int().min(1),
  supportsChat: z.boolean().default(true),
  toolChoiceMode: z.enum(["required", "auto", "none"]).default("none"),
  agenticMode: z.enum(["agentic", "non-agentic"]).default("non-agentic"),
  detectedVia: z.string().default("configuration"),
  details: z.string().optional(),
});

export const providerSettingsSchema = z.object({
  provider: z.enum(["gravityforge-local", "ollama", "lm-studio", "openai-compatible"]), baseUrl: z.string().url(), model: z.string(),
  temperature: z.number().min(0).max(2), topP: z.number().min(0).max(1),
  topK: z.number().int().min(0).max(1000).nullable(), repetitionPenalty: z.number().min(0.1).max(2).nullable(),
  contextLength: z.number().int().min(1024).max(1_048_576), maxOutputTokens: z.number().int().min(1).max(131_072),
  timeoutMs: z.number().int().min(1).max(600_000), retryOnce: z.boolean(), capabilities: modelCapabilitiesSchema,
});

export type ProviderSettings = z.infer<typeof providerSettingsSchema>;
export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export const DEFAULT_SETTINGS: ProviderSettings = {
  provider: "gravityforge-local", baseUrl: "http://127.0.0.1/v1", model: "", temperature: 0.7, topP: 0.8,
  topK: 20, repetitionPenalty: 1.05, contextLength: 32_768, maxOutputTokens: 4_096, timeoutMs: 120_000,
  retryOnce: true,
  capabilities: { supportsTools: false, supportsVision: false, supportsStreaming: false, supportsReasoning: false, supportsChat: true, toolChoiceMode: "none", agenticMode: "non-agentic", detectedVia: "configuration", contextWindow: 32_768, maxOutputTokens: 4_096 },
};

export const toolDefinitionSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/), description: z.string().min(1).max(1024),
  parameters: z.record(z.string(), z.unknown()), riskLevel: z.enum(["READ", "WRITE", "DESTRUCTIVE", "DANGEROUS"]),
});
export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;

export const toolCallSchema = z.object({
  id: z.string().min(1), type: z.literal("function"),
  function: z.object({ name: z.string().min(1), arguments: z.unknown() }),
});
export type ToolCall = z.infer<typeof toolCallSchema>;

export const chatContentPartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("image_url"),
    image_url: z.object({
      url: z.string().refine((value) => /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) || /^https:\/\//.test(value), "Image URL must be HTTPS or a supported data URL"),
      detail: z.enum(["auto", "low", "high"]).optional(),
    }),
  }),
]);
export type ChatContentPart = z.infer<typeof chatContentPartSchema>;

export const chatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.union([z.string(), z.array(chatContentPartSchema).min(1)]).nullable(),
  name: z.string().optional(), toolCallId: z.string().optional(), toolCalls: z.array(toolCallSchema).default([]),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export interface ModelInfo { id: string; ownedBy?: string }
export interface TokenUsage { prompt_tokens: number; completion_tokens: number; total_tokens: number }
export interface ChatOptions { messages: ChatMessage[]; tools: ToolDefinition[]; toolChoice?: "auto" | "none" | Record<string, unknown> }
export interface ChatResponse { message: ChatMessage; usage?: TokenUsage }

export const modelErrorSchema = z.object({
  code: z.enum(["INVALID_CONFIG", "CONNECTION_FAILED", "TIMEOUT", "HTTP_ERROR", "INVALID_RESPONSE", "MODEL_UNAVAILABLE", "CONTEXT_OVERFLOW", "MALFORMED_TOOL_CALL", "STREAM_INTERRUPTED", "CANCELLED", "INTERNAL"]),
  message: z.string(), status: z.number().nullable().optional(), retryable: z.boolean().optional(),
});

export class ModelProviderError extends Error {
  constructor(public readonly code: z.infer<typeof modelErrorSchema>["code"], message: string, public readonly status?: number | null, public readonly retryable = false) {
    super(message); this.name = "ModelProviderError";
  }
}

export function normalizeModelError(error: unknown): ModelProviderError {
  const parsed = modelErrorSchema.safeParse(error);
  if (parsed.success) return new ModelProviderError(parsed.data.code, parsed.data.message, parsed.data.status, parsed.data.retryable);
  return new ModelProviderError("INTERNAL", error instanceof Error ? error.message : String(error));
}

export const SQUARE_NUMBER_TOOL: ToolDefinition = {
  name: "square_number",
  description: "Return the square of a number. Request this tool instead of calculating directly when the user asks for a square.",
  parameters: { type: "object", properties: { value: { type: "number", description: "Number to square" } }, required: ["value"], additionalProperties: false },
  riskLevel: "READ",
};
