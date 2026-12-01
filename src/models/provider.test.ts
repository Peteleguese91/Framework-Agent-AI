import { describe, expect, it } from "vitest";
import { GravityForgeLocalProvider, LMStudioProvider, OllamaProvider, OpenAICompatibleProvider, ProviderRegistry } from "./provider";
import { DEFAULT_SETTINGS } from "./types";

describe("provider registry", () => {
  it("registers interchangeable providers and rejects duplicates", () => {
    const registry = new ProviderRegistry();
    registry.register(new LMStudioProvider());
    registry.register(new OpenAICompatibleProvider());
    expect(registry.get("lm-studio").id).toBe("lm-studio");
    expect(registry.list()).toHaveLength(2);
    expect(() => registry.register(new LMStudioProvider())).toThrow("already registered");
  });

  it("exposes GravityForge Local and Ollama as first-class providers", () => {
    const registry = new ProviderRegistry();
    registry.register(new GravityForgeLocalProvider());
    registry.register(new OllamaProvider());
    expect(registry.get("gravityforge-local").id).toBe("gravityforge-local");
    expect(registry.get("ollama").id).toBe("ollama");
  });

  it("uses manual capability overrides", () => {
    const provider = new LMStudioProvider();
    const settings = { ...DEFAULT_SETTINGS, capabilities: { ...DEFAULT_SETTINGS.capabilities, supportsTools: false, supportsVision: true } };
    expect(provider.supportsTools(settings)).toBe(false);
    expect(provider.supportsVision(settings)).toBe(true);
    expect(provider.capabilities(settings).contextWindow).toBe(32768);
  });

  it("falls back to non-agentic capability when structured tool calls are absent", async () => {
    const provider = new LMStudioProvider();
    provider.healthCheck = () => Promise.resolve();
    provider.chat = () => Promise.resolve({ message: { role: "assistant", content: "4", toolCalls: [] } });
    const settings = { ...DEFAULT_SETTINGS, provider: "lm-studio" as const, capabilities: { ...DEFAULT_SETTINGS.capabilities, supportsTools: true } };
    await expect(provider.detectCapabilities(settings)).resolves.toMatchObject({ supportsTools: false });
  });
});
