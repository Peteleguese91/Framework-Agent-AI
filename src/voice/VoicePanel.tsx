import { useEffect, useState } from "react";
import { useComputerStore } from "../computer/computerStore";
import { useVoiceStore } from "./voiceStore";
import { LaunchButton } from "../ui/components/LaunchButton";

export function VoicePanel() {
  const voice = useVoiceStore(); const computer = useComputerStore((state) => state.status); const [settingsOpen, setSettingsOpen] = useState(false); const [guardPrompt, setGuardPrompt] = useState(false);
  const active = voice.settings.enabled;
  const hwTier = voice.hardware?.tier ?? (voice.hardware ? (voice.hardware.recommendedProfile === "BALANCED" ? "GREEN" : "YELLOW") : undefined);
  const handleEnable = () => {
    if (voice.hardware && voice.hardware.canRunLocalVoice === false && voice.settings.sttEnabled && !guardPrompt) {
      setGuardPrompt(true);
      return;
    }
    setGuardPrompt(false);
    void voice.enable();
  };
  return <section className={`voice-panel ${active ? "voice-active" : "voice-compact"} ${voice.status.phase === "LISTENING" ? "listening" : ""}`} aria-label="Voice Mode">
    <div className="voice-heading"><strong>VOICE</strong><span>{voice.status.phase}</span><button onClick={() => setSettingsOpen((value) => !value)} aria-label="Voice settings">⚙</button></div>
    {(active || settingsOpen) ? <>
      <div className="voice-summary"><span>Microphone: {voice.devices.find((item) => item.id === voice.settings.inputDevice)?.name ?? "None"}</span><span>Computer: {computer?.authorized ? "ON" : "OFF"}</span></div>
      <div className="voice-level" aria-label={`Input level ${voice.inputLevel.level}`}><span>Input level: {voice.inputLevel.level}</span><div><i style={{ width: `${Math.min(100, voice.inputLevel.peak * 400)}%` }} /></div></div>
    </> : null}
    {settingsOpen ? <VoiceSettings /> : null}
    {active ? <div className="voice-actions">
      <button className="push-to-talk" disabled={!voice.settings.sttEnabled || (voice.busy && voice.status.phase !== "LISTENING")} onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); void voice.beginPushToTalk(); }} onPointerUp={() => void voice.endPushToTalk()} onPointerCancel={() => void voice.endPushToTalk()}>Hold to Talk</button>
      <button type="button" className={(voice.settings as { handsFree?: boolean }).handsFree ? "hands-free-btn active" : "hands-free-btn"} disabled={!voice.settings.sttEnabled} onClick={() => void voice.updateSettings({ handsFree: !(voice.settings as { handsFree?: boolean }).handsFree } as never)} title="Continuous hands-free voice loop">{(voice.settings as { handsFree?: boolean }).handsFree ? "Hands-Free ON" : "Hands-Free"}</button>
      {voice.status.phase === "SPEAKING" ? <button onClick={() => void voice.interruptSpeech()}>Stop speech</button> : null}
      <button className="danger-button" onClick={() => void voice.stopAgent()}>Stop all</button><button onClick={() => void voice.disable()}>Off</button>
    </div> : <>
      <LaunchButton label="Voice Features: OFF — Enable" icon="mic" className="voice-enable gf-launch-compact" disabled={voice.busy} onClick={handleEnable} />
      {guardPrompt ? (
        <div className="voice-guard-banner" role="alert">
          <strong>Attenzione risorse ({hwTier ?? "RED"})</strong>
          <p>{voice.hardware?.advisory ?? "RAM libera bassa per i modelli vocali locali."}</p>
          <div className="voice-guard-actions">
            <button type="button" onClick={() => { voice.updateSettings({ sttEnabled: false, resourceProfile: "LOW_RESOURCE" }); setGuardPrompt(false); void voice.enable(); }}>Solo TTS leggero</button>
            <button type="button" onClick={() => { setGuardPrompt(false); void voice.enable(); }}>Attiva comunque</button>
            <button type="button" onClick={() => setGuardPrompt(false)}>Annulla</button>
          </div>
        </div>
      ) : null}
    </>}
    {voice.transcript ? <div className="voice-transcript"><b>YOU</b> {voice.transcript.text}<small>Language: {voice.transcript.detectedLanguage ?? voice.transcript.languageRequested} · model: {voice.transcript.modelName} · STT {voice.transcript.speechEndToTranscriptMs} ms</small><small>Input {voice.transcript.audio.inputSampleRate} Hz/{voice.transcript.audio.inputChannels} ch → {voice.transcript.audio.processedSampleRate} Hz mono · level {voice.transcript.audio.level} · RMS {voice.transcript.audio.rms.toFixed(4)} · peak {voice.transcript.audio.peak.toFixed(4)} · silence {voice.transcript.audio.silencePercent.toFixed(1)}%</small><small>Session {voice.transcript.captureSessionId} · RAW {voice.transcript.rawCaptureHash} · RESAMPLED {voice.transcript.postResampleHash} · WHISPER {voice.transcript.whisperInputHash}</small>{voice.transcript.diagnosticFiles.length ? <small>Diagnostic files: {voice.transcript.diagnosticFiles.join(" · ")}</small> : null}</div> : null}
    {voice.response ? <div className="voice-transcript"><b>ASSISTANT</b> {voice.response}</div> : null}
    {Object.keys(voice.metrics).length ? <small className="voice-metrics">STT {voice.metrics.speechEndToTranscriptMs ?? "—"} ms · LLM first {voice.metrics.transcriptToFirstTokenMs ?? "—"} ms · total {voice.metrics.totalResponseMs ?? "—"} ms</small> : null}
    {voice.status.error ? <p className="voice-error">{voice.status.error.code}: {voice.status.error.message}</p> : null}
  </section>;
}

function VoiceSettings() {
  const { settings, devices, hardware, updateSettings } = useVoiceStore();
  const testMicrophone = useVoiceStore((state) => state.testMicrophone); const testVoiceOutput = useVoiceStore((state) => state.testVoiceOutput); const captureIntegrityTest = useVoiceStore((state) => state.captureIntegrityTest); const selfTest = useVoiceStore((state) => state.selfTest); const busy = useVoiceStore((state) => state.busy);
  const [advanced, setAdvanced] = useState(false); const [showTech, setShowTech] = useState(false); const [playBack, setPlayBack] = useState(true);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() =>
    typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis.getVoices() : [],
  );

  useEffect(() => {
    if (devices.length === 0) {
      void useVoiceStore.getState().refreshDevices();
    }
  }, [devices.length]);

  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const sync = () => setVoices(window.speechSynthesis.getVoices());
    sync();
    window.speechSynthesis.addEventListener("voiceschanged", sync);
    return () => window.speechSynthesis.removeEventListener("voiceschanged", sync);
  }, []);

  const inputs = devices.filter((device) => device.kind === "input" && (advanced || device.category === "Microphone"));
  const modelName = settings.sttModelPath.split("/").at(-1) || "Not configured"; const estimatedMemory = modelName.includes("medium") ? "~2.0 GiB measured" : modelName.includes("small") ? "~752 MiB measured" : modelName.includes("base") ? "~285 MiB measured" : "Unknown";
  return <div className="voice-settings">
    <div className={`voice-compat-card tier-${(hardware?.tier ?? "YELLOW").toLowerCase()}`}>
      <div className="voice-compat-head">
        <strong>Compatibilità PC</strong>
        <span>{hardware?.tier === "GREEN" ? "🟢 Locale Completo" : hardware?.tier === "RED" ? "🔴 Solo Leggero / Cloud" : "🟡 Modalità Leggera"}</span>
      </div>
      <small>{hardware ? `${(hardware.totalMemoryGib ?? 0).toFixed(1)} GiB RAM (${(hardware.availableMemoryGib ?? 0).toFixed(1)} GiB liberi) · ${hardware.cpuThreads ?? 4} thread · ${hardware.supportedGpu ? "GPU Voce" : "CPU"}` : "Rilevamento hardware…"}</small>
      {hardware?.advisory ? <small>{hardware.advisory}</small> : null}
    </div>

    <label>Lingua<select value={settings.language} onChange={(e) => updateSettings({ language: e.target.value as "auto" | "it" | "en" })}><option value="auto">Auto</option><option value="it">Italiano</option><option value="en">English</option></select></label>
    <label>Tipo di voce<select value={settings.ttsVoice} onChange={(e) => updateSettings({ ttsVoice: e.target.value })}><option value="">Automatica (Nova / migliore)</option><optgroup label="Voci Neurali (OpenAI)"><option value="nova">Nova (femminile, calda)</option><option value="shimmer">Shimmer (femminile, chiara)</option><option value="alloy">Alloy (neutra, equilibrata)</option><option value="echo">Echo (maschile, morbida)</option><option value="fable">Fable (espressiva)</option><option value="onyx">Onyx (maschile, profonda)</option></optgroup><optgroup label="Voci di Sistema">{voices.map((v) => <option key={v.name} value={v.name}>{v.name} ({v.lang})</option>)}</optgroup></select></label>
    <label>Microfono<select value={settings.inputDevice} onChange={(e) => updateSettings({ inputDevice: e.target.value })}>{inputs.map((d) => <option key={d.id} value={d.id}>{d.name}{d.isDefault ? " (default)" : ""}{!d.available ? " — non disponibile" : ""}</option>)}</select></label>
    <label>Altoparlante<select value={settings.outputDevice} onChange={(e) => updateSettings({ outputDevice: e.target.value })}>{devices.filter((d) => d.kind === "output").map((d) => <option key={d.id} value={d.id}>{d.name}{d.isDefault ? " (default)" : ""}</option>)}</select></label>

    <label className="voice-check"><input type="checkbox" checked={settings.sttEnabled} onChange={(e) => updateSettings({ sttEnabled: e.target.checked })} />Input vocale (Speech-to-Text)</label>
    <label className="voice-check"><input type="checkbox" checked={settings.ttsEnabled} onChange={(e) => updateSettings({ ttsEnabled: e.target.checked })} />Risposta vocale (Text-to-Speech)</label>
    <label className="voice-check"><input type="checkbox" checked={settings.autoSpeak} onChange={(e) => updateSettings({ autoSpeak: e.target.checked })} />Leggi risposte automaticamente</label>

    <div className="voice-self-test">
      <button type="button" disabled={busy || !settings.inputDevice} onClick={() => void testMicrophone(playBack)}>Test Mic (5s)</button>
      <button type="button" disabled={busy || !settings.ttsEnabled} onClick={() => void testVoiceOutput()}>Test Voce</button>
      <button type="button" onClick={() => updateSettings({ minimumSpeechMs: 180, silenceTimeoutMs: 450, speechRate: 1.08 })}>Profilo Veloce</button>
    </div>
    {selfTest ? <small className={selfTest.result.startsWith("PASS") ? "voice-test-pass" : "voice-error"}>{selfTest.result.replaceAll("_", " ")} · {selfTest.durationMs} ms</small> : null}

    <button type="button" className="voice-advanced-toggle" onClick={() => setShowTech((v) => !v)}>
      {showTech ? "▾ Nascondi impostazioni avanzate" : "▸ Impostazioni avanzate (Whisper, Piper, VAD)"}
    </button>

    {showTech ? <>
      <label>Resource profile<select value={settings.resourceProfile} onChange={(e) => updateSettings({ resourceProfile: e.target.value as "LOW_RESOURCE" | "BALANCED" })}><option value="LOW_RESOURCE">LOW RESOURCE — CPU-friendly / Push-to-Talk</option><option value="BALANCED">BALANCED — selected model / Push-to-Talk</option></select></label>
      <small>STT model: {modelName} · memory: {estimatedMemory} · status: {settings.enabled && settings.sttEnabled ? "READY (on demand)" : "UNLOADED"}</small>
      <fieldset>
        <label className="voice-check"><input type="checkbox" checked={advanced} onChange={(e) => setAdvanced(e.target.checked)} />Show monitor/virtual inputs</label>
        <label className="voice-check"><input type="checkbox" checked={playBack} onChange={(e) => setPlayBack(e.target.checked)} />Play mic sample locally</label>
        <button disabled={busy || selfTest?.result !== "PASS_VOICE_SIGNAL_DETECTED" || selfTest.deviceId !== settings.inputDevice} onClick={() => void captureIntegrityTest()}>Single-buffer integrity test (7 s)</button>
        <label>STT model<input value={settings.sttModelPath} onChange={(e) => updateSettings({ sttModelPath: e.target.value })} placeholder="/path/ggml-base.bin" /></label>
        <label>STT runtime<input value={settings.sttExecutable} onChange={(e) => updateSettings({ sttExecutable: e.target.value })} /></label>
        <label>VAD threshold<input type="number" min="0.001" max="1" step="0.001" value={settings.vadThreshold} onChange={(e) => updateSettings({ vadThreshold: Number(e.target.value) })} /></label>
        <label>Silence timeout (ms)<input type="number" min="100" max="5000" value={settings.silenceTimeoutMs} onChange={(e) => updateSettings({ silenceTimeoutMs: Number(e.target.value) })} /></label>
        <label className="voice-check"><input type="checkbox" checked={settings.useVad} onChange={(e) => updateSettings({ useVad: e.target.checked })} />Use VAD segment</label>
        <label className="voice-check"><input type="checkbox" checked={settings.diagnosticMode} onChange={(e) => updateSettings({ diagnosticMode: e.target.checked })} />Preserve diagnostic audio</label>
        {settings.diagnosticMode ? <label>Diagnostic directory<input value={settings.diagnosticDirectory} onChange={(e) => updateSettings({ diagnosticDirectory: e.target.value })} placeholder="Existing local directory" /></label> : null}
      </fieldset>
      <fieldset disabled={!settings.ttsEnabled}>
        <label>TTS engine<select value={settings.ttsEngine} onChange={(e) => updateSettings({ ttsEngine: e.target.value as "piper" | "espeak", ttsExecutable: e.target.value === "piper" ? "piper" : "espeak-ng" })}><option value="espeak">espeak-ng</option><option value="piper">Piper</option></select></label>
        <label>TTS voice<input value={settings.ttsVoice} onChange={(e) => updateSettings({ ttsVoice: e.target.value })} placeholder={settings.language === "it" ? "it" : "en"} /></label>
        {settings.ttsEngine === "piper" ? <><label>Piper model<input value={settings.ttsModelPath} onChange={(e) => updateSettings({ ttsModelPath: e.target.value })} /></label><label>Piper config<input value={settings.ttsConfigPath} onChange={(e) => updateSettings({ ttsConfigPath: e.target.value })} /></label></> : null}
        <label>Speech rate<input type="number" min="0.5" max="2" step="0.1" value={settings.speechRate} onChange={(e) => updateSettings({ speechRate: Number(e.target.value) })} /></label>
        <label>PTT shortcut<input value={settings.shortcut} onChange={(e) => updateSettings({ shortcut: e.target.value })} placeholder="Ctrl+Space (optional)" /></label>
      </fieldset>
    </> : null}
  </div>;
}
