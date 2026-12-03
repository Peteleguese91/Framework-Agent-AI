import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { isDesktopRuntime } from "../platform/runtime";
import { sqliteClient, type ProviderProfile } from "../storage";
import { modelApi } from "./modelApi";
import {
  localRuntimeApi,
  STOPPED_RUNTIME,
  type HardwareProfile,
  type LocalRuntimeConfig,
  type RuntimeDiscovery,
  type RuntimeStatus,
} from "./localRuntime";
import { providerRegistry } from "./provider";
import {
  DEFAULT_SETTINGS,
  SQUARE_NUMBER_TOOL,
  normalizeModelError,
  providerSettingsSchema,
  type ChatMessage,
  type ModelInfo,
  type ProviderSettings,
  type TokenUsage,
  type ToolCall,
} from "./types";

const STORAGE_KEY = "gravityforge.models.v1";
const ACTIVE_PROFILE_ID = "default";
const LOCAL_RUNTIME_KEY = "gravityforge.local-runtime.v1";
const FIRST_RUN_KEY = "gravityforge.first-run.v1";

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "error";
export interface ConversationMessage extends ChatMessage { id: string }
interface DeltaEvent { requestId: string; content: string }
interface CompleteEvent { requestId: string; content: string; toolCalls: ToolCall[]; usage?: TokenUsage }
interface ErrorEvent { requestId: string; error: unknown }

interface ModelState {
  settings: ProviderSettings; models: ModelInfo[]; connection: ConnectionStatus; settingsOpen: boolean;
  localConfig: LocalRuntimeConfig; runtime: RuntimeStatus; hardware: HardwareProfile | null; discovery: RuntimeDiscovery | null;
  remoteEndpoint: boolean; messages: ConversationMessage[]; usage: TokenUsage | null;
  activeRequestId: string | null; generating: boolean; error: string | null;
  initialize: () => Promise<void>; openSettings: () => void; closeSettings: () => void;
  saveSettings: (settings: ProviderSettings, apiKey?: string) => Promise<void>;
  saveLocalConfig: (config: LocalRuntimeConfig) => void; loadRuntime: () => Promise<void>;
  unloadRuntime: () => Promise<void>; restartRuntime: () => Promise<void>; testCapabilities: () => Promise<void>;
  refreshModels: () => Promise<void>; testConnection: () => Promise<void>; selectModel: (model: string) => void;
  send: (content: string) => Promise<void>; cancel: () => Promise<void>; clearError: () => void;
}

let listening: Promise<void> | null = null;
let nextMessage = 1;
let settingsEpoch = 0;
let localConfigEpoch = 0;
let persistQueue: Promise<void> = Promise.resolve();

const DEFAULT_LOCAL_CONFIG: LocalRuntimeConfig = {
  modelPath: "", useCustomRuntime: false, backend: "auto", contextLength: 32_768,
  cpuThreads: Math.max(1, Math.floor((globalThis.navigator?.hardwareConcurrency ?? 4) / 2)),
  parallelism: 1, startupTimeoutMs: 120_000,
};

function parseLocalConfig(value: unknown): LocalRuntimeConfig {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw) as unknown; }
    catch { return DEFAULT_LOCAL_CONFIG; }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return DEFAULT_LOCAL_CONFIG;
  }
  const obj = raw as Partial<LocalRuntimeConfig>;
  return {
    ...DEFAULT_LOCAL_CONFIG,
    ...obj,
    modelPath: typeof obj.modelPath === "string" ? obj.modelPath : DEFAULT_LOCAL_CONFIG.modelPath,
    useCustomRuntime: typeof obj.useCustomRuntime === "boolean" ? obj.useCustomRuntime : DEFAULT_LOCAL_CONFIG.useCustomRuntime,
    backend: obj.backend === "auto" || obj.backend === "vulkan" || obj.backend === "cuda" || obj.backend === "cpu"
      ? obj.backend : DEFAULT_LOCAL_CONFIG.backend,
    contextLength: typeof obj.contextLength === "number" && Number.isFinite(obj.contextLength) ? obj.contextLength : DEFAULT_LOCAL_CONFIG.contextLength,
    cpuThreads: typeof obj.cpuThreads === "number" && Number.isFinite(obj.cpuThreads) ? obj.cpuThreads : DEFAULT_LOCAL_CONFIG.cpuThreads,
    parallelism: typeof obj.parallelism === "number" && Number.isFinite(obj.parallelism) ? obj.parallelism : DEFAULT_LOCAL_CONFIG.parallelism,
    startupTimeoutMs: typeof obj.startupTimeoutMs === "number" && Number.isFinite(obj.startupTimeoutMs) ? obj.startupTimeoutMs : DEFAULT_LOCAL_CONFIG.startupTimeoutMs,
  };
}

export function isRemoteEndpoint(baseUrl: string): boolean {
  try { return !["localhost", "127.0.0.1", "::1"].includes(new URL(baseUrl).hostname.toLowerCase()); }
  catch { return false; }
}

export function parseProviderSettings(value: unknown): ProviderSettings {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw) as unknown; }
    catch { return DEFAULT_SETTINGS; }
  }
  const parsed = providerSettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}

export function loadProviderSettings(storage: Pick<Storage, "getItem">): ProviderSettings {
  const raw = storage.getItem(STORAGE_KEY);
  if (!raw) return DEFAULT_SETTINGS;
  return parseProviderSettings(raw);
}

function profileToSettings(profile: ProviderProfile): ProviderSettings {
  return parseProviderSettings({
    ...DEFAULT_SETTINGS,
    ...profile.config,
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    model: profile.model,
    capabilities: {
      ...DEFAULT_SETTINGS.capabilities,
      ...profile.capabilities,
    },
  });
}

function enqueuePersist(task: () => Promise<void>): Promise<void> {
  const next = persistQueue.then(task, task);
  persistQueue = next.catch(() => undefined);
  return next;
}

async function persistSettings(settings: ProviderSettings, apiKey?: string): Promise<void> {
  await sqliteClient.saveProviderProfile({
    id: ACTIVE_PROFILE_ID,
    name: settings.provider,
    provider: settings.provider,
    baseUrl: settings.baseUrl,
    model: settings.model,
    config: settings,
    capabilities: settings.capabilities,
    isDefault: true,
  });
  if (apiKey !== undefined) {
    await sqliteClient.setProviderApiKey(
      ACTIVE_PROFILE_ID,
      apiKey.trim().length > 0 ? apiKey : null,
    );
  }
}

function text(error: unknown): string { return normalizeModelError(error).message; }
function toApiMessage(message: ConversationMessage): ChatMessage {
  return { role: message.role, content: message.content, name: message.name, toolCallId: message.toolCallId, toolCalls: message.toolCalls };
}

function appendDelta(state: ModelState, requestId: string, content: string): Partial<ModelState> {
  if (!state.generating || state.activeRequestId && state.activeRequestId !== requestId) return {};
  const messages = state.messages.map((message, index) => index === state.messages.length - 1 && message.role === "assistant"
    ? { ...message, content: (typeof message.content === "string" ? message.content : "") + content } : message);
  return { messages, activeRequestId: requestId };
}

const BROWSER_DEFAULT_SETTINGS: ProviderSettings = !isDesktopRuntime()
  ? {
      ...DEFAULT_SETTINGS,
      provider: "openai-compatible",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
      model: "gemini-2.0-flash",
    }
  : DEFAULT_SETTINGS;

const toBrowserModels = (ids: string[]): ModelInfo[] =>
  Array.from(new Set(ids)).map((id) => ({ id, name: id }));

export const useModelStore = create<ModelState>((set, get) => ({
  settings: BROWSER_DEFAULT_SETTINGS,
  models: !isDesktopRuntime() ? toBrowserModels(["gemini-2.0-flash", "gemini-1.5-flash", "gpt-4o-mini"]) : [],
  connection: !isDesktopRuntime() ? "connected" : "disconnected",
  settingsOpen: false,
  remoteEndpoint: !isDesktopRuntime(),
  localConfig: DEFAULT_LOCAL_CONFIG, runtime: STOPPED_RUNTIME, hardware: null, discovery: null,
  messages: [], usage: null, activeRequestId: null, generating: false, error: null,
  initialize: async () => {
    const initSettingsEpoch = settingsEpoch;
    const initLocalEpoch = localConfigEpoch;
    try {
      const [profiles, rawLocalConfig, firstRun] = await Promise.all([
        sqliteClient.listProviderProfiles(),
        sqliteClient.getSetting(LOCAL_RUNTIME_KEY),
        sqliteClient.getSetting(FIRST_RUN_KEY),
      ]);
      const availableProfiles = Array.isArray(profiles) ? profiles : [];
      const activeProfile = availableProfiles.find((profile) => profile.isDefault)
        ?? availableProfiles.find((profile) => profile.id === ACTIVE_PROFILE_ID)
        ?? availableProfiles[0];
      const settings = activeProfile
        ? profileToSettings(activeProfile)
        : DEFAULT_SETTINGS;
      const localConfig = parseLocalConfig(rawLocalConfig);
      set((state) => ({
        settingsOpen: firstRun!=="complete",
        ...(initSettingsEpoch === settingsEpoch
          ? {
              settings,
              remoteEndpoint: settings.provider !== "gravityforge-local" && isRemoteEndpoint(settings.baseUrl),
            }
          : { settings: state.settings, remoteEndpoint: state.remoteEndpoint }),
        ...(initLocalEpoch === localConfigEpoch
          ? { localConfig }
          : { localConfig: state.localConfig }),
      }));
    } catch (error) {
      set({ error: text(error) });
    }
    if (!listening) {
      listening = Promise.all([
        listen<RuntimeStatus>("local-runtime-status", ({ payload }) => set({ runtime: payload })),
        listen<DeltaEvent>("model-stream-delta", ({ payload }) => set((state) => appendDelta(state, payload.requestId, payload.content))),
        listen<CompleteEvent>("model-stream-complete", ({ payload }) => set((state) => {
          if (state.activeRequestId && state.activeRequestId !== payload.requestId) return {};
          const messages = state.messages.map((message, index) => index === state.messages.length - 1 && message.role === "assistant"
            ? { ...message, content: payload.content, toolCalls: payload.toolCalls } : message);
          return { messages, usage: payload.usage ?? null, generating: false, activeRequestId: null, error: null };
        })),
        listen<ErrorEvent>("model-stream-error", ({ payload }) => set((state) => {
          if (state.activeRequestId && state.activeRequestId !== payload.requestId) return {};
          const normalized = normalizeModelError(payload.error);
          return { generating: false, activeRequestId: null, error: normalized.code === "CANCELLED" ? null : normalized.message };
        })),
      ]).then(() => undefined).catch((error: unknown) => { listening = null; set({ error: text(error) }); });
    }
    await listening;
    try {
      const [runtime, hardware, discovery] = await Promise.all([localRuntimeApi.status(), localRuntimeApi.hardware(), localRuntimeApi.discovery()]);
      set({ runtime, hardware, discovery });
    } catch (error) { set({ error: text(error) }); }
  },
  openSettings: () => set({ settingsOpen: true }), closeSettings: () => set({ settingsOpen: false }),
  saveSettings: async (candidate, apiKey) => {
    settingsEpoch += 1;
    const settings = providerSettingsSchema.parse(candidate);
    if (settings.provider === "openai-compatible" && isDesktopRuntime()) await modelApi.setApiKey(apiKey);
    if (!isDesktopRuntime() && apiKey !== undefined && typeof localStorage !== "undefined") {
      if (apiKey.trim()) localStorage.setItem("kiri.browserApiKey", apiKey.trim());
      else localStorage.removeItem("kiri.browserApiKey");
    }
    await enqueuePersist(() => persistSettings(settings, apiKey));
    const activeModel = settings.model?.trim() || "gpt-4o-mini";
    const nextSettings = !isDesktopRuntime() ? { ...settings, model: activeModel } : settings;
    const browserModels = !isDesktopRuntime()
      ? toBrowserModels([activeModel, "gemini-2.0-flash", "gemini-1.5-flash", "gpt-4o-mini"])
      : [];
    set({
      settings: nextSettings,
      models: browserModels,
      connection: !isDesktopRuntime() ? "connected" : "disconnected",
      remoteEndpoint: nextSettings.provider !== "gravityforge-local" && isRemoteEndpoint(nextSettings.baseUrl),
      error: null,
    });
  },
  saveLocalConfig: (config) => {
    localConfigEpoch += 1;
    set({ localConfig: config });
    void enqueuePersist(async () => {
      await sqliteClient.setSetting(LOCAL_RUNTIME_KEY, config);
      await sqliteClient.setSetting(FIRST_RUN_KEY, "complete");
    }).catch((error: unknown) => {
      set({ error: text(error) });
    });
  },
  loadRuntime: async () => {
    set({ connection: "connecting", error: null });
    try {
      get().saveLocalConfig(get().localConfig);
      const runtime = await localRuntimeApi.start(get().localConfig);
      set({ runtime, connection: "connected" });
      await get().refreshModels();
    } catch (error) { set({ connection: "error", error: text(error) }); }
  },
  unloadRuntime: async () => {
    try {
      const runtime = await localRuntimeApi.stop();
      settingsEpoch += 1;
      const settings = { ...get().settings, model: "", capabilities: { ...get().settings.capabilities, supportsTools: false, supportsStreaming: false } };
      set({ runtime, settings, models: [], connection: "disconnected", error: null });
      await enqueuePersist(() => persistSettings(settings));
    } catch (error) { set({ error: text(error) }); }
  },
  restartRuntime: async () => {
    set({ connection: "connecting", error: null });
    try { const runtime = await localRuntimeApi.restart(); set({ runtime, connection: "connected" }); await get().refreshModels(); }
    catch (error) { set({ connection: "error", error: text(error) }); }
  },
  testCapabilities: async () => {
    try {
      if (get().settings.provider !== "gravityforge-local") {
        const capabilities = await modelApi.probeCapabilities(get().settings);
        settingsEpoch += 1;
        const settings = { ...get().settings, capabilities };
        set({ settings, error: null });
        await enqueuePersist(() => persistSettings(settings));
        return;
      }
      const capabilities = await localRuntimeApi.testCapabilities();
      const runtime = { ...get().runtime, capabilities };
      settingsEpoch += 1;
      const settings = { ...get().settings, capabilities: { ...get().settings.capabilities, supportsTools: capabilities.toolCalling && capabilities.toolChoiceRequired, supportsStreaming: capabilities.streaming } };
      set({ runtime, settings, error: capabilities.agentMode ? null : capabilities.detail ?? "Agent Mode unavailable" });
      await enqueuePersist(() => persistSettings(settings));
    } catch (error) {
      const settings = {
        ...get().settings,
        capabilities: {
          ...get().settings.capabilities,
          supportsTools: false,
          agenticMode: "non-agentic" as const,
          toolChoiceMode: "none" as const,
        },
      };
      set({ settings, error: text(error) });
    }
  },
  refreshModels: async () => {
    set({ connection: "connecting", error: null });
    try {
      const models = await providerRegistry.get(get().settings.provider).listModels(get().settings);
      const selected = models.some((model) => model.id === get().settings.model) ? get().settings.model : models[0]?.id ?? "";
      settingsEpoch += 1;
      const settings = { ...get().settings, model: selected };
      set({ models, settings, connection: "connected" });
      await enqueuePersist(() => persistSettings(settings));
    } catch (error) { set({ connection: "error", error: text(error) }); }
  },
  testConnection: async () => {
    set({ connection: "connecting", error: null });
    try { await providerRegistry.get(get().settings.provider).healthCheck(get().settings); set({ connection: "connected" }); }
    catch (error) { set({ connection: "error", error: text(error) }); }
  },
  selectModel: (model) => {
    settingsEpoch += 1;
    const settings = { ...get().settings, model };
    set({ settings });
    void enqueuePersist(() => persistSettings(settings)).catch((error: unknown) => {
      set({ error: text(error) });
    });
  },
  send: async (content) => {
    const prompt = content.trim();
    if (!prompt || get().generating) return;
    if (!get().settings.model) { set({ error: "Select a model before sending a message" }); return; }
    const user: ConversationMessage = { id: String(nextMessage++), role: "user", content: prompt, toolCalls: [] };
    const assistant: ConversationMessage = { id: String(nextMessage++), role: "assistant", content: "", toolCalls: [] };
    const history = [...get().messages, user];
    set({ messages: [...history, assistant], generating: true, activeRequestId: null, usage: null, error: null });
    try {
      if (!isDesktopRuntime()) {
        const s = get().settings;
        const base = (s.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
        const apiKey = typeof localStorage !== "undefined" ? localStorage.getItem("kiri.browserApiKey") : null;
        let reply = "";
        if (base.includes("generativelanguage.googleapis.com") || (apiKey ?? "").startsWith("AQ.")) {
          const modelId = (s.model || "gemini-2.0-flash").replace(/^models\//, "");
          const endpoint = (apiKey ?? "").startsWith("AQ.")
            ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${modelId}:generateContent?key=${encodeURIComponent(apiKey ?? "")}`
            : `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(apiKey ?? "")}`;
          const res = await fetch(
            endpoint,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                contents: history.map((m) => ({
                  role: m.role === "assistant" ? "model" : "user",
                  parts: [{ text: typeof m.content === "string" ? m.content : "" }],
                })),
              }),
            },
          );
          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            throw new Error(`Gemini API ${res.status}: ${errText || res.statusText}`);
          }
          const json = (await res.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          reply = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
        } else {
          const res = await fetch(`${base}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            },
            body: JSON.stringify({
              model: s.model,
              messages: history.map((m) => ({
                role: m.role,
                content: typeof m.content === "string" ? m.content : "",
              })),
            }),
          });
          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            throw new Error(`API ${res.status}: ${errText || res.statusText}`);
          }
          const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
          reply = json.choices?.[0]?.message?.content ?? "";
        }
        set((state) => ({
          messages: state.messages.map((m) => (m.id === assistant.id ? { ...m, content: reply } : m)),
          generating: false,
          activeRequestId: null,
        }));
        return;
      }
      const provider = providerRegistry.get(get().settings.provider);
      const tools = provider.supportsTools(get().settings) ? [SQUARE_NUMBER_TOOL] : [];
      const options = { messages: history.map(toApiMessage), tools, toolChoice: tools.length ? "auto" as const : undefined };
      if (provider.supportsStreaming(get().settings)) {
        const requestId = await provider.streamChat(get().settings, options);
        if (get().generating) set({ activeRequestId: requestId });
      } else {
        const response = await provider.chat(get().settings, options);
        set((state) => ({
          messages: state.messages.map((message, index) => index === state.messages.length - 1
            ? { ...message, content: response.message.content, toolCalls: response.message.toolCalls } : message),
          usage: response.usage ?? null,
          generating: false,
          activeRequestId: null,
        }));
      }
    } catch (error) { set({ generating: false, activeRequestId: null, error: text(error) }); }
  },
  cancel: async () => {
    const requestId = get().activeRequestId;
    if (!requestId) return;
    try { await modelApi.cancel(requestId); } catch (error) { set({ error: text(error) }); }
  },
  clearError: () => set({ error: null }),
}));
