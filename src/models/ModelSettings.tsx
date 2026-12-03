import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useState } from "react";
import { useModelStore } from "./modelStore";
import { providerSettingsSchema, type ProviderSettings } from "./types";
import { localRuntimeApi, type LocalRuntimeConfig, type ModelInspection, type RuntimeCapabilities } from "./localRuntime";
import { LaunchButton } from "../ui/components/LaunchButton";
import { KiriLogo } from "../ui/components/KiriLogo";

const API_PRESETS: Array<{ label: string; provider: ProviderSettings["provider"]; baseUrl: string }> = [
  { label: "OpenAI", provider: "openai-compatible", baseUrl: "https://api.openai.com/v1" },
  { label: "Gemini", provider: "openai-compatible", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  { label: "Claude (OpenRouter)", provider: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1" },
  { label: "Groq", provider: "openai-compatible", baseUrl: "https://api.groq.com/openai/v1" },
  { label: "Ollama", provider: "ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  { label: "LM Studio", provider: "lm-studio", baseUrl: "http://127.0.0.1:1234/v1" },
];

function number(value: string): number { return Number(value); }
function size(bytes?: number): string { return bytes ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : "Unknown"; }

function CapabilityRows({ capabilities }: { capabilities?: RuntimeCapabilities }) {
  const status = capabilities ?? { chat: false, streaming: false, toolCalling: false, toolChoiceRequired: false, agentMode: false };
  return <div className="capability-grid wide" aria-label="Runtime capabilities">
    <strong>Capability Status</strong>
    <span>Chat <b className={status.chat ? "pass" : "fail"}>{status.chat ? "PASS" : "NOT TESTED / FAIL"}</b></span>
    <span>Streaming <b className={status.streaming ? "pass" : "fail"}>{status.streaming ? "PASS" : "NOT TESTED / FAIL"}</b></span>
    <span>Tool Calling <b className={status.toolCalling ? "pass" : "fail"}>{status.toolCalling ? "PASS" : "NOT TESTED / FAIL"}</b></span>
    <span>tool_choice required <b className={status.toolChoiceRequired ? "pass" : "fail"}>{status.toolChoiceRequired ? "PASS" : "NOT TESTED / FAIL"}</b></span>
    <span>Agent Mode <b className={status.agentMode ? "pass" : "fail"}>{status.agentMode ? "AVAILABLE" : "UNAVAILABLE"}</b></span>
  </div>;
}

export function ModelSettings() {
  const store = useModelStore();
  const [draft, setDraft] = useState<ProviderSettings>(store.settings);
  const [local, setLocal] = useState<LocalRuntimeConfig>(store.localConfig);
  const [validation, setValidation] = useState<string | null>(null);
  const [inspection, setInspection] = useState<ModelInspection | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  useEffect(() => {
    if (store.settingsOpen) { setDraft(store.settings); setLocal(store.localConfig); setValidation(null); }
  }, [store.settingsOpen, store.settings, store.localConfig]);
  useEffect(() => {
    if (!store.settingsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") store.closeSettings(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [store]);
  if (!store.settingsOpen) return null;

  const isLocal = draft.provider === "gravityforge-local";
  const change = <K extends keyof ProviderSettings>(key: K, value: ProviderSettings[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const localChange = <K extends keyof LocalRuntimeConfig>(key: K, value: LocalRuntimeConfig[K]) => setLocal((current) => ({ ...current, [key]: value }));
  const chooseModel = async () => {
    const selected = await open({ multiple: false, directory: false, filters: [{ name: "GGUF models", extensions: ["gguf"] }] });
    if (typeof selected === "string") {
      localChange("modelPath", selected);
      try { setInspection(await localRuntimeApi.inspectModel(selected, local.gpuOffload)); setValidation(null); }
      catch (error) { setInspection(null); setValidation(error instanceof Error ? error.message : String(error)); }
    }
  };
  const chooseBinary = async () => {
    const selected = await open({ multiple: false, directory: false });
    if (typeof selected === "string") localChange("binaryPath", selected);
  };
  const apply = async (requireRunnableLocal = false): Promise<boolean> => {
    const normalized = isLocal
      ? { ...draft, baseUrl: "http://127.0.0.1/v1", contextLength: local.contextLength, capabilities: { ...draft.capabilities, contextWindow: local.contextLength } }
      : { ...draft, baseUrl: draft.baseUrl || "http://127.0.0.1:11434/v1" };
    const parsed = providerSettingsSchema.safeParse(normalized);
    if (!parsed.success) { setValidation(parsed.error.issues[0]?.message ?? "Invalid model settings"); return false; }
    if (requireRunnableLocal && isLocal && (!local.modelPath.toLowerCase().endsWith(".gguf") || local.cpuThreads < 1 || local.parallelism < 1)) {
      setValidation("Select a GGUF model and use positive CPU threads and parallelism."); return false;
    }
    try {
      store.saveLocalConfig(local);
      await store.saveSettings(parsed.data, apiKey);
      setValidation(null); return true;
    } catch (error) { setValidation(error instanceof Error ? error.message : String(error)); return false; }
  };

  return <div className="settings-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) store.closeSettings(); }}>
    <section className="model-settings kiri-model-settings" role="dialog" aria-modal="true" aria-label="AI Runtime settings">
      <header><div className="kcc-title-wrap"><KiriLogo size={24} /><div><span>KIRI // INTELLIGENCE</span><h2>AI Runtime</h2></div></div><button onClick={store.closeSettings} aria-label="Close runtime settings" title="Close (Esc)">×</button></header>
      <div className="runtime-mode-tabs" role="tablist" aria-label="Runtime mode">
        <button
          type="button"
          role="tab"
          aria-selected={isLocal}
          className={isLocal ? "active" : undefined}
          onClick={() => setDraft((current) => ({ ...current, provider: "gravityforge-local", baseUrl: "http://127.0.0.1/v1", model: "", topK: current.topK ?? 20, repetitionPenalty: current.repetitionPenalty ?? 1.05 }))}
        >
          <strong>🖥 Modello Locale</strong>
          <small>Offline sul tuo PC (GGUF)</small>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!isLocal}
          className={!isLocal ? "active" : undefined}
          onClick={() => setDraft((current) => ({ ...current, provider: isLocal ? "openai-compatible" : current.provider, baseUrl: isLocal ? "https://api.openai.com/v1" : current.baseUrl, model: "" }))}
        >
          <strong>☁️ API / Server Esterno</strong>
          <small>OpenAI, Gemini, Claude, Ollama</small>
        </button>
      </div>
      <div className="settings-grid">
        {!isLocal ? <label>Provider<select value={draft.provider} onChange={(event) => {
          const provider = event.target.value as ProviderSettings["provider"];
          const defaults: Record<ProviderSettings["provider"], string> = {
            "gravityforge-local": "http://127.0.0.1/v1", ollama: "http://127.0.0.1:11434/v1",
            "lm-studio": "http://127.0.0.1:1234/v1", "openai-compatible": "https://api.openai.com/v1",
          };
          setDraft((current) => ({ ...current, provider, baseUrl: defaults[provider], model: "", topK: provider === "openai-compatible" ? null : current.topK ?? 20, repetitionPenalty: provider === "openai-compatible" ? null : current.repetitionPenalty ?? 1.05, capabilities: { ...current.capabilities, supportsTools: false, supportsStreaming: provider !== "openai-compatible" } }));
        }}><option value="ollama">Ollama</option><option value="lm-studio">LM Studio</option><option value="openai-compatible">OpenAI Compatible</option></select></label> : null}

        {!isLocal ? <div className="preset-chips wide" aria-label="Quick API presets">
          <span>Quick presets:</span>
          {API_PRESETS.map((preset) => (
            <button key={preset.label} type="button" className={draft.baseUrl === preset.baseUrl ? "active" : undefined} onClick={() => setDraft((current) => ({ ...current, provider: preset.provider, baseUrl: preset.baseUrl, model: "", topK: preset.provider === "openai-compatible" ? null : current.topK ?? 20, repetitionPenalty: preset.provider === "openai-compatible" ? null : current.repetitionPenalty ?? 1.05 }))}>
              {preset.label}
            </button>
          ))}
        </div> : null}

        {isLocal ? <>
          <div className="runtime-summary wide">
            <strong>Kiri Local</strong>
            <span>Runtime source <b>{store.runtime.runtimeSource ?? store.discovery?.source ?? "Bundled"}</b></span>
            <span>Local Runtime <b>{store.discovery?.llamaCppVersion ?? "Unavailable"}</b></span>
            <span>Runtime health <b>{store.runtime.state === "READY" ? "READY" : store.discovery?.health ?? store.runtime.state}</b></span>
            {(store.discovery?.warnings ?? []).map((warning) => <em key={warning}>{warning}</em>)}
          </div>
          <label className="wide path-input">Model GGUF<input readOnly value={local.modelPath} placeholder="Select a local .gguf file" /><button type="button" onClick={() => void chooseModel()}>Browse</button></label>
          <label>Backend<select value={local.backend} onChange={(event) => localChange("backend", event.target.value as LocalRuntimeConfig["backend"])}>
            <option value="auto">Auto</option><option value="vulkan">Vulkan</option><option value="cuda">CUDA</option><option value="cpu">CPU</option>
          </select></label>
          <label>Context<input type="number" min="1024" max="1048576" value={local.contextLength} onChange={(event) => localChange("contextLength", number(event.target.value))} /></label>
          {store.hardware ? <div className="hardware-summary wide"><strong>Detected hardware</strong><span>{store.hardware.cpu ?? "CPU unknown"}</span><span>{store.hardware.gpu ?? "No GPU detected"}</span><span>{size(store.hardware.ramBytes)} RAM · {store.hardware.architecture}</span></div> : null}
          {inspection ? <div className="model-inspection wide"><strong>Model compatibility estimate</strong><span>GGUF v{inspection.ggufVersion} · {size(inspection.sizeBytes)}</span><span>Estimated RAM: {size(inspection.estimatedRamBytes)}</span><span>{inspection.recommendation}</span><em>{inspection.warnings.join(" · ")}</em></div> : null}
          <CapabilityRows capabilities={store.runtime.capabilities} />
        </> : <>
          <label className="wide">Provider URL<input type="url" value={draft.baseUrl} onChange={(event) => change("baseUrl", event.target.value)} /></label>
          {draft.provider === "openai-compatible" ? <label className="wide">API Key<input type="password" autoComplete="off" placeholder="sk-... / AIza... (incolla la tua chiave API)" value={apiKey} onChange={(event) => setApiKey(event.target.value)} /></label> : null}
          <label className="wide">Model<select value={draft.model} onChange={(event) => change("model", event.target.value)}><option value="">Select a model</option>{(store.models ?? []).map((model) => <option key={model.id} value={model.id}>{model.id}</option>)}</select></label>
          <div className="capability-grid wide" aria-label="Provider capabilities">
            <span>Agent Mode <b className={store.settings.capabilities.supportsTools ? "pass" : "fail"}>{store.settings.capabilities.supportsTools ? "AGENTIC" : "NON-AGENTIC / UNAVAILABLE"}</b></span>
            <span>Streaming <b className={store.settings.capabilities.supportsStreaming ? "pass" : "fail"}>{store.settings.capabilities.supportsStreaming ? "PASS" : "FAIL"}</b></span>
          </div>
        </>}

        <button type="button" className="voice-advanced-toggle wide" onClick={() => setShowAdvanced((v) => !v)}>
          {showAdvanced ? "▾ Nascondi parametri avanzati" : "▸ Parametri avanzati (Temperature, Tokens, Threads)"}
        </button>

        {showAdvanced ? <>
          {isLocal ? <>
            <label>Runtime State<input readOnly value={store.runtime.state} /></label>
            <label>Model size<input readOnly value={size(store.runtime.modelSize)} /></label>
            <label>GPU Offload<input type="number" min="0" placeholder="Auto" value={local.gpuOffload ?? ""} onChange={(event) => localChange("gpuOffload", event.target.value === "" ? undefined : number(event.target.value))} /></label>
            <label>CPU Threads<input type="number" min="1" value={local.cpuThreads} onChange={(event) => localChange("cpuThreads", number(event.target.value))} /></label>
            <label>Parallelism<input type="number" min="1" max="16" value={local.parallelism} onChange={(event) => localChange("parallelism", number(event.target.value))} /></label>
            <label>Startup timeout ms<input type="number" min="1000" max="600000" value={local.startupTimeoutMs} onChange={(event) => localChange("startupTimeoutMs", number(event.target.value))} /></label>
            <label className="check wide"><input type="checkbox" checked={local.useCustomRuntime} onChange={(event) => localChange("useCustomRuntime", event.target.checked)} />Use custom llama-server (advanced)</label>
            {local.useCustomRuntime ? <label className="wide path-input">Custom llama-server<input readOnly value={local.binaryPath ?? ""} placeholder="Select an executable" /><button type="button" onClick={() => void chooseBinary()}>Browse</button></label> : null}
          </> : null}
          <label>Temperature<input type="number" step="0.1" min="0" max="2" value={draft.temperature} onChange={(event) => change("temperature", number(event.target.value))} /></label>
          <label>Max output tokens<input type="number" min="1" value={draft.maxOutputTokens} onChange={(event) => change("maxOutputTokens", number(event.target.value))} /></label>
        </> : null}
      </div>
      {!isLocal && (store.remoteEndpoint || (() => { try { return !["localhost", "127.0.0.1", "::1"].includes(new URL(draft.baseUrl).hostname); } catch { return false; } })()) ? <p className="remote-warning">Remote endpoint: prompts and tool definitions leave this device.</p> : null}
      {validation || store.error || store.runtime.error ? <p className="settings-error">{validation ?? store.error ?? store.runtime.error}</p> : null}
      <footer>
        <span className={`connection-state ${store.connection}`}>{isLocal ? store.runtime.state : store.connection}</span>
        {isLocal ? <>
          <LaunchButton label="Unload" icon="unload" className="gf-launch-sm" onClick={() => void store.unloadRuntime()} disabled={store.runtime.state === "STOPPED" || store.runtime.state === "STOPPING"} />
          <LaunchButton label="Restart" icon="refresh" className="gf-launch-sm" onClick={() => void store.restartRuntime()} disabled={store.runtime.state !== "READY"} />
          <LaunchButton label="Test Capabilities" icon="test" className="gf-launch-sm" onClick={() => void store.testCapabilities()} disabled={store.runtime.state !== "READY"} />
          <LaunchButton label="Load" icon="load" className="gf-launch-sm" onClick={() => void (async () => { if (await apply(true)) await store.loadRuntime(); })()} disabled={["STARTING", "LOADING_MODEL", "STOPPING"].includes(store.runtime.state)} />
        </> : <>
          <LaunchButton label="Test Capabilities" icon="test" className="gf-launch-sm" onClick={() => void (async () => { if (await apply()) await store.testCapabilities(); })()} disabled={store.connection === "connecting"} />
          <LaunchButton label="Refresh Models" icon="refresh" className="gf-launch-sm" onClick={() => void (async () => { if (await apply()) await store.refreshModels(); })()} disabled={store.connection === "connecting"} />
          <LaunchButton label="Test Connection" icon="test" className="gf-launch-sm" onClick={() => void (async () => { if (await apply()) await store.testConnection(); })()} disabled={store.connection === "connecting"} />
        </>}
        <LaunchButton label="Save" icon="save" className="gf-launch-sm" onClick={() => void (async () => { if (await apply()) store.closeSettings(); })()} />
      </footer>
    </section>
  </div>;
}
