// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const modelApiMock = vi.hoisted(() => ({
  setApiKey: vi.fn().mockResolvedValue(undefined),
  listModels: vi.fn().mockResolvedValue([]),
  healthCheck: vi.fn().mockResolvedValue(undefined),
  chat: vi.fn(),
  streamChat: vi.fn(),
  cancel: vi.fn().mockResolvedValue(undefined),
}));

const localRuntimeApiMock = vi.hoisted(() => ({
  status: vi.fn(),
  hardware: vi.fn(),
  discovery: vi.fn(),
  inspectModel: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  restart: vi.fn(),
  testCapabilities: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("./modelApi", () => ({ modelApi: modelApiMock }));
vi.mock("./localRuntime", async () => {
  const actual = await vi.importActual<typeof import("./localRuntime")>("./localRuntime");
  return { ...actual, localRuntimeApi: localRuntimeApiMock };
});

import { sqliteClient } from "../storage";
import { STOPPED_RUNTIME, type HardwareProfile, type RuntimeDiscovery } from "./localRuntime";
import { useModelStore } from "./modelStore";
import { DEFAULT_SETTINGS } from "./types";

const HARDWARE: HardwareProfile = {
  os: "linux",
  architecture: "x86_64",
  cpuThreads: 8,
  availableBackends: ["cpu"],
  recommendedBackend: "cpu",
};

const DISCOVERY: RuntimeDiscovery = {
  source: "none",
  bundledBackends: ["cpu"],
  availableBackends: ["cpu"],
  recommendedBackend: "cpu",
  health: "ok",
  warnings: [],
};

async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("modelStore SQLite persistence", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    localRuntimeApiMock.status.mockResolvedValue(STOPPED_RUNTIME);
    localRuntimeApiMock.hardware.mockResolvedValue(HARDWARE);
    localRuntimeApiMock.discovery.mockResolvedValue(DISCOVERY);
    await sqliteClient.saveProviderProfile({
      id: "default",
      name: DEFAULT_SETTINGS.provider,
      provider: DEFAULT_SETTINGS.provider,
      baseUrl: DEFAULT_SETTINGS.baseUrl,
      model: DEFAULT_SETTINGS.model,
      config: DEFAULT_SETTINGS,
      capabilities: DEFAULT_SETTINGS.capabilities,
      isDefault: true,
    });
    await sqliteClient.setProviderApiKey("default", null);
    await sqliteClient.setSetting("gravityforge.local-runtime.v1", null);
    await sqliteClient.setSetting("gravityforge.first-run.v1", null);
    useModelStore.setState({
      settings: DEFAULT_SETTINGS,
      models: [],
      connection: "disconnected",
      settingsOpen: false,
      remoteEndpoint: false,
      error: null,
    });
  });

  it("opens settings on first run and restores persisted settings, local config, and apiKey status", async () => {
    await useModelStore.getState().initialize();
    expect(useModelStore.getState().settingsOpen).toBe(true);

    const updated = {
      ...DEFAULT_SETTINGS,
      provider: "openai-compatible" as const,
      baseUrl: "https://api.example.com/v1",
      model: "gpt-4o-mini",
    };
    await useModelStore.getState().saveSettings(updated, "sk-test-secret");
    useModelStore.getState().saveLocalConfig({
      modelPath: "/models/qwen.gguf",
      useCustomRuntime: false,
      backend: "vulkan",
      contextLength: 16384,
      cpuThreads: 4,
      parallelism: 2,
      startupTimeoutMs: 60000,
    });
    await flushAsync();

    // Subsequent selectModel updates profile without wiping the stored API key
    useModelStore.getState().selectModel("gpt-4o");
    await flushAsync();

    expect(await sqliteClient.hasProviderApiKey("default")).toBe(true);

    // Reset in-memory Zustand state and re-hydrate from sqliteClient
    useModelStore.setState({
      settings: DEFAULT_SETTINGS,
      settingsOpen: true,
      remoteEndpoint: false,
    });
    await useModelStore.getState().initialize();

    expect(useModelStore.getState().settings.provider).toBe("openai-compatible");
    expect(useModelStore.getState().settings.model).toBe("gpt-4o");
    expect(useModelStore.getState().remoteEndpoint).toBe(true);
    expect(useModelStore.getState().localConfig.modelPath).toBe("/models/qwen.gguf");
    expect(useModelStore.getState().localConfig.backend).toBe("vulkan");
    expect(useModelStore.getState().settingsOpen).toBe(false);
  });

  it("falls back safely when persisted local-runtime setting is malformed", async () => {
    await sqliteClient.setSetting("gravityforge.local-runtime.v1", "not-valid-json");
    await sqliteClient.setSetting("gravityforge.first-run.v1", "complete");

    await useModelStore.getState().initialize();

    expect(useModelStore.getState().settingsOpen).toBe(false);
    expect(useModelStore.getState().localConfig.contextLength).toBe(32768);
  });

  it("does not overwrite newer saveLocalConfig when localRuntimeApi resolves later", async () => {
    let resolveStatus!: (value: typeof STOPPED_RUNTIME) => void;
    localRuntimeApiMock.status.mockReturnValue(
      new Promise<typeof STOPPED_RUNTIME>((resolve) => {
        resolveStatus = resolve;
      }),
    );

    const initPromise = useModelStore.getState().initialize();
    await flushAsync();

    useModelStore.getState().saveLocalConfig({
      modelPath: "/models/newer.gguf",
      useCustomRuntime: true,
      backend: "cpu",
      contextLength: 8192,
      cpuThreads: 2,
      parallelism: 1,
      startupTimeoutMs: 30000,
    });

    resolveStatus(STOPPED_RUNTIME);
    await initPromise;

    expect(useModelStore.getState().localConfig.modelPath).toBe("/models/newer.gguf");
  });
});
