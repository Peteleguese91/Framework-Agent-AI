import path from "node:path";
import { collectRustFiles } from "./cargo-contract.mjs";
import fsp from "node:fs/promises";

export const STREAMING_MODEL_SEED = Object.freeze({
  provider: "ollama",
  baseUrl: "http://127.0.0.1:11434/v1",
  model: "qwen3-8b-mock",
  temperature: 0.7,
  topP: 0.8,
  topK: 20,
  repetitionPenalty: 1.05,
  contextLength: 32768,
  maxOutputTokens: 4096,
  timeoutMs: 120000,
  retryOnce: true,
  capabilities: {
    supportsTools: true,
    supportsVision: false,
    supportsStreaming: true,
    supportsReasoning: false,
    contextWindow: 32768,
    maxOutputTokens: 4096,
  },
});

export function createMockAudioDevices() {
  return [
    {
      id: "alsa_input.mock-mic",
      name: "Mock Microphone",
      isDefault: true,
      kind: "input",
      category: "Microphone",
      nodeId: 42,
      mediaClass: "Audio/Source",
      sampleSpecification: "s16le 2ch 48000Hz",
      profile: "analog-stereo",
      activePort: "analog-input-mic",
      muted: false,
      volumePercent: 85,
      available: true,
      hardwareId: "mock-hw-mic-1",
    },
    {
      id: "alsa_output.mock-spk",
      name: "Mock Speaker",
      isDefault: true,
      kind: "output",
      category: "Output",
      nodeId: 43,
      mediaClass: "Audio/Sink",
      sampleSpecification: "s16le 2ch 48000Hz",
      profile: "analog-stereo",
      activePort: "analog-output-speaker",
      muted: false,
      volumePercent: 100,
      available: true,
      hardwareId: "mock-hw-spk-1",
    },
  ];
}

/**
 * Arrow-function-only browser command overrides matching workspace-sandbox.mjs serialization
 * and Rust voice_* serde schemas.
 */
export function createVoiceBrowserCommands() {
  return {
    voice_status: () => {
      const s = (window.__gfVoiceMockState = window.__gfVoiceMockState || {
        phase: "OFF",
        microphoneActive: false,
        playbackActive: false,
        error: null,
      });
      return { ...s };
    },
    voice_devices: () => [
      {
        id: "alsa_input.mock-mic",
        name: "Mock Microphone",
        isDefault: true,
        kind: "input",
        category: "Microphone",
        nodeId: 42,
        mediaClass: "Audio/Source",
        sampleSpecification: "s16le 2ch 48000Hz",
        profile: "analog-stereo",
        activePort: "analog-input-mic",
        muted: false,
        volumePercent: 85,
        available: true,
        hardwareId: "mock-hw-mic-1",
      },
      {
        id: "alsa_output.mock-spk",
        name: "Mock Speaker",
        isDefault: true,
        kind: "output",
        category: "Output",
        nodeId: 43,
        mediaClass: "Audio/Sink",
        sampleSpecification: "s16le 2ch 48000Hz",
        profile: "analog-stereo",
        activePort: "analog-output-speaker",
        muted: false,
        volumePercent: 100,
        available: true,
        hardwareId: "mock-hw-spk-1",
      },
    ],
    voice_hardware_recommendation: () => ({
      totalMemoryGib: 16.0,
      cpuThreads: 8,
      supportedGpu: false,
      recommendedProfile: "LOW_RESOURCE",
    }),
    voice_runtime_status: () => {
      const r = (window.__gfVoiceRuntimeState = window.__gfVoiceRuntimeState || {
        state: "READY",
        sttReady: true,
        ttsReady: true,
        detail: "Resident runtime ready",
      });
      return { ...r };
    },
    voice_runtime_load: (args) => {
      const r = {
        state: "READY",
        sttReady: Boolean(args && args.stt),
        ttsReady: Boolean(args && args.tts),
        detail: "Resident runtime ready",
      };
      window.__gfVoiceRuntimeState = r;
      return { ...r };
    },
    voice_runtime_unload: () => {
      const r = { state: "UNLOADED", sttReady: false, ttsReady: false, detail: null };
      window.__gfVoiceRuntimeState = r;
      return { ...r };
    },
    voice_enable: () => {
      const s = (window.__gfVoiceMockState = window.__gfVoiceMockState || {});
      s.phase = "IDLE";
      s.microphoneActive = false;
      s.playbackActive = false;
      s.error = null;
      return { ...s };
    },
    voice_disable: () => {
      const s = (window.__gfVoiceMockState = window.__gfVoiceMockState || {});
      s.phase = "OFF";
      s.microphoneActive = false;
      s.playbackActive = false;
      s.error = null;
      return { ...s };
    },
    voice_start_listening: () => {
      const s = (window.__gfVoiceMockState = window.__gfVoiceMockState || {});
      s.phase = "LISTENING";
      s.microphoneActive = true;
      s.playbackActive = false;
      s.error = null;
      return { ...s };
    },
    voice_stop_and_transcribe: () => ({
      text: "hello",
      detectedLanguage: "en",
      durationMs: 300,
      speechMs: 250,
      speechEndToTranscriptMs: 35,
      languageRequested: "auto",
      modelName: "ggml-base.bin",
      audio: {
        inputSampleRate: 48000,
        inputChannels: 2,
        inputBitsPerSample: 16,
        processedSampleRate: 16000,
        processedChannels: 1,
        rawDurationMs: 300,
        processedDurationMs: 250,
        vadDurationMs: 250,
        rms: 0.15,
        peak: 0.45,
        clippedPercent: 0,
        silencePercent: 10,
        level: "OK",
      },
      diagnosticFiles: [],
      whisperWarnings: [],
      captureSessionId: "mock-cap-1",
      deviceFingerprint: {
        deviceId: "alsa_input.mock-mic",
        hardwareId: "mock-hw-mic-1",
        nodeId: 42,
        mediaClass: "Audio/Source",
        sampleSpecification: "s16le 2ch 48000Hz",
        profile: "analog-stereo",
        activePort: "analog-input-mic",
      },
      rawCaptureHash: "abc123",
      postResampleHash: "def456",
      whisperInputHash: "ghi789",
    }),
    voice_speak: () => {
      const s = (window.__gfVoiceMockState = window.__gfVoiceMockState || {});
      s.phase = "IDLE";
      s.microphoneActive = false;
      s.playbackActive = false;
      s.error = null;
      return { ...s };
    },
    voice_speak_stream_chunk: (args) => {
      const s = (window.__gfVoiceMockState = window.__gfVoiceMockState || {});
      const isFinal = Boolean(args && args.isFinal);
      s.phase = isFinal ? "IDLE" : "SPEAKING";
      s.microphoneActive = false;
      s.playbackActive = !isFinal;
      s.error = null;
      return null;
    },
    voice_benchmark: (args) => {
      const raw = args && typeof args.promptText === "string" ? args.promptText.trim() : "";
      return {
        implemented: true,
        promptText: raw || "GravityForge voice latency benchmark.",
        sttLatencyMs: 42,
        ttsFirstAudioMs: 35,
        totalLatencyMs: 95,
        detail: "Mock E2E benchmark",
      };
    },
    voice_interrupt: () => {
      const s = (window.__gfVoiceMockState = window.__gfVoiceMockState || {});
      s.phase = "INTERRUPTED";
      s.microphoneActive = false;
      s.playbackActive = false;
      s.error = null;
      return { ...s };
    },
  };
}

/**
 * Node-side Tauri mock commands for esbuild-bundled voiceStore / voiceApi tests.
 */
export function createVoiceNodeMocks(overrides = {}) {
  const state = {
    phase: "OFF",
    microphoneActive: false,
    playbackActive: false,
    error: null,
  };
  let runtime = {
    state: "READY",
    sttReady: true,
    ttsReady: true,
    detail: "Resident runtime ready",
  };
  const devices = createMockAudioDevices();

  return {
    voice_status: () => ({ ...state }),
    voice_devices: () => devices.map((d) => ({ ...d })),
    voice_hardware_recommendation: () => ({
      totalMemoryGib: 16.0,
      cpuThreads: 8,
      supportedGpu: false,
      recommendedProfile: "LOW_RESOURCE",
    }),
    voice_runtime_status: () => ({ ...runtime }),
    voice_runtime_load: (args) => {
      runtime = {
        state: "READY",
        sttReady: Boolean(args?.stt),
        ttsReady: Boolean(args?.tts),
        detail: "Resident runtime ready",
      };
      return { ...runtime };
    },
    voice_runtime_unload: () => {
      runtime = { state: "UNLOADED", sttReady: false, ttsReady: false, detail: null };
      return { ...runtime };
    },
    voice_enable: () => {
      state.phase = "IDLE";
      state.microphoneActive = false;
      state.playbackActive = false;
      state.error = null;
      return { ...state };
    },
    voice_disable: () => {
      state.phase = "OFF";
      state.microphoneActive = false;
      state.playbackActive = false;
      state.error = null;
      return { ...state };
    },
    voice_start_listening: () => {
      state.phase = "LISTENING";
      state.microphoneActive = true;
      state.playbackActive = false;
      state.error = null;
      return { ...state };
    },
    voice_stop_and_transcribe: () => ({
      text: "hello",
      detectedLanguage: "en",
      durationMs: 300,
      speechMs: 250,
      speechEndToTranscriptMs: 30,
      languageRequested: "auto",
      modelName: "ggml-base.bin",
      audio: {
        inputSampleRate: 48000,
        inputChannels: 2,
        inputBitsPerSample: 16,
        processedSampleRate: 16000,
        processedChannels: 1,
        rawDurationMs: 300,
        processedDurationMs: 250,
        vadDurationMs: 250,
        rms: 0.15,
        peak: 0.45,
        clippedPercent: 0,
        silencePercent: 10,
        level: "OK",
      },
      diagnosticFiles: [],
      whisperWarnings: [],
      captureSessionId: "mock-cap-1",
      deviceFingerprint: {
        deviceId: "alsa_input.mock-mic",
        hardwareId: "mock-hw-mic-1",
        nodeId: 42,
        mediaClass: "Audio/Source",
        sampleSpecification: "s16le 2ch 48000Hz",
        profile: "analog-stereo",
        activePort: "analog-input-mic",
      },
      rawCaptureHash: "abc123",
      postResampleHash: "def456",
      whisperInputHash: "ghi789",
    }),
    voice_speak: () => {
      state.phase = "IDLE";
      state.microphoneActive = false;
      state.playbackActive = false;
      state.error = null;
      return { ...state };
    },
    voice_speak_stream_chunk: (args) => {
      const isFinal = Boolean(args?.isFinal);
      state.phase = isFinal ? "IDLE" : "SPEAKING";
      state.microphoneActive = false;
      state.playbackActive = !isFinal;
      state.error = null;
      return null;
    },
    voice_benchmark: (args) => {
      const raw = typeof args?.promptText === "string" ? args.promptText.trim() : "";
      return {
        implemented: true,
        promptText: raw || "GravityForge voice latency benchmark.",
        sttLatencyMs: 42,
        ttsFirstAudioMs: 35,
        totalLatencyMs: 95,
        detail: "Mock E2E benchmark",
      };
    },
    voice_interrupt: () => {
      state.phase = "INTERRUPTED";
      state.microphoneActive = false;
      state.playbackActive = false;
      state.error = null;
      return { ...state };
    },
    ...overrides,
  };
}

/**
 * Recursively read all Rust files under src-tauri/src/voice/.
 */
export async function collectVoiceRustSources(repoRoot) {
  const voiceDir = path.join(repoRoot, "src-tauri", "src", "voice");
  const files = await collectRustFiles(voiceDir);
  const contents = await Promise.all(
    files.map(async (file) => ({
      path: path.relative(repoRoot, file),
      text: await fsp.readFile(file, "utf8"),
    }))
  );
  return contents;
}

/**
 * Parse PCM16 mono WAV data chunk properly (walking RIFF subchunks).
 */
export function extractPcm16MonoSamples(wavBuffer) {
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
    throw new Error("Invalid WAV buffer");
  }
  const riff = wavBuffer.toString("ascii", 0, 4);
  const wave = wavBuffer.toString("ascii", 8, 12);
  if (riff !== "RIFF" || wave !== "WAVE") {
    throw new Error(`Not a RIFF/WAVE buffer (${riff}/${wave})`);
  }

  let offset = 12;
  let sampleRate = 22050;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt " && bodyStart + 16 <= wavBuffer.length) {
      channels = wavBuffer.readUInt16LE(bodyStart + 2);
      sampleRate = wavBuffer.readUInt32LE(bodyStart + 4);
      bitsPerSample = wavBuffer.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataStart = bodyStart;
      dataSize = Math.min(chunkSize, wavBuffer.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV format (dataStart=${dataStart}, bits=${bitsPerSample})`);
  }

  const sampleCount = Math.floor(dataSize / 2);
  const samples = new Float64Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const s = wavBuffer.readInt16LE(dataStart + i * 2);
    samples[i] = s / 32768;
  }

  return {
    sampleRate,
    channels,
    bitsPerSample,
    samples,
    durationMs: (sampleCount / Math.max(1, channels) / sampleRate) * 1000,
  };
}

/**
 * Slice normalized [-1, 1] PCM samples into fixed-duration telemetry frames (default 20ms = 50 Hz).
 */
export function computePcmFrameTelemetry(samples, sampleRate, frameMs = 20) {
  const frameSize = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const frames = [];
  for (let start = 0; start < samples.length; start += frameSize) {
    const end = Math.min(samples.length, start + frameSize);
    const count = end - start;
    let sumSq = 0;
    let peak = 0;
    let zeros = 0;
    for (let i = start; i < end; i += 1) {
      const abs = Math.abs(samples[i]);
      sumSq += samples[i] * samples[i];
      if (abs > peak) peak = abs;
      if (abs < 1e-4) zeros += 1;
    }
    frames.push({
      rms: Math.sqrt(sumSq / count),
      peak: Math.min(1, peak),
      zeroPercent: (zeros / count) * 100,
    });
  }
  return frames;
}

/**
 * Complete browser command overrides for mounting full App.tsx in Vite + CDP
 * without TopBar/VoicePanel/WorkspaceStore runtime crashes due to schema mismatches
 * in workspace-sandbox.mjs defaultCommands.
 */
export function createAppBrowserCommands(overrides = {}) {
  return {
    ...createVoiceBrowserCommands(),
    workspace_status: () => [null, []],
    local_runtime_status: () => ({
      state: "STOPPED",
      logs: [],
      capabilities: {
        chat: false,
        streaming: false,
        toolCalling: false,
        toolChoiceRequired: false,
        agentMode: false,
      },
    }),
    local_runtime_hardware_profile: () => ({
      os: "linux",
      architecture: "x86_64",
      cpuThreads: 8,
      availableBackends: ["cpu"],
      recommendedBackend: "cpu",
    }),
    local_runtime_discovery: () => ({
      source: "Bundled",
      bundledBackends: ["cpu"],
      availableBackends: ["cpu"],
      recommendedBackend: "cpu",
      health: "ok",
      warnings: [],
    }),
    computer_status: () => ({
      enabled: false,
      backend: "xdg-desktop-portal",
      authorized: false,
      displayCount: 1,
      windowControl: "supported",
      screenshotRequiresConsent: true,
    }),
    terminal_status: () => null,
    db_list_provider_profiles: () => [],
    db_save_provider_profile: () => null,
    db_set_provider_api_key: () => null,
    db_has_provider_api_key: () => false,
    db_get_setting: () => null,
    db_set_setting: () => null,
    model_set_api_key: () => null,
    ...overrides,
  };
}
