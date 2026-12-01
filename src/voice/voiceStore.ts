import { create } from "zustand";
import { useAgentStore } from "../agent/agentStore";
import { useModelStore } from "../models/modelStore";
import { useComputerStore } from "../computer/computerStore";
import { sqliteClient } from "../storage";
import { dispatchVoiceText, isEmergencyCommand } from "./inputRouter";
import { voiceApi } from "./voiceApi";
import {
  DEFAULT_VOICE_SETTINGS,
  type AudioDevice,
  type InputLevel,
  type MicrophoneSelfTest,
  type Transcript,
  type VoiceAudioLevel,
  type VoiceHardwareRecommendation,
  type VoiceMetrics,
  type VoiceSettings,
  type VoiceStatus,
} from "./types";

const KEY = "gravityforge.voice.v1";
const idle: VoiceStatus = { phase: "OFF", microphoneActive: false, playbackActive: false, error: null };
const errorValue = (error: unknown) =>
  typeof error === "object" && error && "code" in error
    ? (error as VoiceStatus["error"])
    : { code: "STT_FAILED" as const, message: error instanceof Error ? error.message : String(error) };

let settingsEpoch = 0;
let persistQueue: Promise<void> = Promise.resolve();
let speechEpoch = 0;

function takeSentences(value: string): { sentences: string[]; remainder: string } {
  const sentences: string[] = [];
  let end = 0;
  const pattern = /[^.!?;:\n]+[.!?;:]+(?:[\s\n]+|$)|[^\n]+\n+/gu;
  for (const match of value.matchAll(pattern)) { sentences.push(match[0].trim()); end = (match.index ?? 0) + match[0].length; }
  let remainder = value.slice(end);
  // Do not wait indefinitely for punctuation from terse or code-oriented
  // models. Emit a natural word-bounded phrase as soon as it is long enough
  // for useful speech, keeping the tail for the next stream delta.
  while (remainder.length >= 96) {
    const boundary = remainder.lastIndexOf(" ", 96);
    const splitAt = boundary >= 48 ? boundary : 96;
    sentences.push(remainder.slice(0, splitAt).trim());
    remainder = remainder.slice(splitAt).trimStart();
  }
  return { sentences: sentences.filter(Boolean), remainder };
}

export function parseVoiceSettings(value: unknown): VoiceSettings {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw) as unknown; }
    catch { return DEFAULT_VOICE_SETTINGS; }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return DEFAULT_VOICE_SETTINGS;
  }
  return {
    ...DEFAULT_VOICE_SETTINGS,
    ...(raw as Partial<VoiceSettings>),
    enabled: false,
  };
}

export function loadVoiceSettings(storage: Pick<Storage, "getItem">): VoiceSettings {
  return parseVoiceSettings(storage.getItem(KEY));
}

interface VoiceStore {
  status: VoiceStatus; settings: VoiceSettings; devices: AudioDevice[]; hardware: VoiceHardwareRecommendation | null; transcript: Transcript | null; response: string; metrics: VoiceMetrics; busy: boolean; inputLevel: InputLevel; audioLevel: VoiceAudioLevel | null; selfTest: MicrophoneSelfTest | null;
  initialize: () => Promise<void>; updateSettings: (patch: Partial<VoiceSettings>) => void; enable: () => Promise<void>; disable: () => Promise<void>;
  testMicrophone: (playBack: boolean) => Promise<void>; testVoiceOutput: () => Promise<void>; captureIntegrityTest: () => Promise<void>; beginPushToTalk: () => Promise<void>; endPushToTalk: () => Promise<void>; interruptSpeech: () => Promise<void>; stopAgent: () => Promise<void>;
}

export const useVoiceStore = create<VoiceStore>((set, get) => ({
  status: idle, settings: DEFAULT_VOICE_SETTINGS, devices: [], hardware: null, transcript: null, response: "", metrics: {}, busy: false, inputLevel: { rms: 0, peak: 0, zeroPercent: 100, level: "NO_SIGNAL" }, audioLevel: null, selfTest: null,
  initialize: async () => {
    const initEpoch = settingsEpoch;
    try {
      const [stored, status, devices, hardware] = await Promise.all([
        sqliteClient.getSetting(KEY),
        voiceApi.status(),
        voiceApi.devices(),
        voiceApi.hardwareRecommendation(),
      ]);
      if (initEpoch === settingsEpoch) {
        const settings = parseVoiceSettings(stored);
        const availableDevices = Array.isArray(devices) ? devices : [];
        const microphones = availableDevices.filter((item) => item.kind === "input" && item.category === "Microphone" && item.available);
        const inputDevice = (microphones.some((item) => item.id === settings.inputDevice) ? settings.inputDevice : "") || microphones.find((item) => item.isDefault)?.id || microphones[0]?.id || "";
        const outputDevice = settings.outputDevice || availableDevices.find((item) => item.kind === "output" && item.isDefault)?.id || "";
        set({ settings: { ...settings, inputDevice, outputDevice }, status: status ?? idle, devices: availableDevices, hardware: hardware ?? null });
      } else {
        set({ status: status ?? idle, devices: Array.isArray(devices) ? devices : [], hardware: hardware ?? null });
      }
      await voiceApi.onInputLevel((inputLevel) => set({ inputLevel }));
      await voiceApi.onAudioLevel((incoming) => {
        if (incoming?.source !== "mic" && incoming?.source !== "tts") return;
        const clamp = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
        const audioLevel = {
          ...incoming,
          rms: clamp(incoming.rms),
          peak: clamp(incoming.peak),
          bands: Array.isArray(incoming.bands) ? incoming.bands.map(clamp) : [],
          timestampMs: Number.isFinite(incoming.timestampMs) && incoming.timestampMs >= 0 ? incoming.timestampMs : Date.now(),
        };
        set((state) => ({
        audioLevel,
        inputLevel: audioLevel.source === "mic" ? {
          rms: audioLevel.rms,
          peak: audioLevel.peak,
          zeroPercent: state.inputLevel.zeroPercent,
          level: audioLevel.peak < 0.001 ? "NO_SIGNAL" : audioLevel.peak >= 0.999 ? "CLIPPING" : audioLevel.rms < 0.003 ? "LOW" : "OK",
        } : state.inputLevel,
        }));
      });
    } catch (error) {
      set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } });
    }
  },
  updateSettings: (patch) => {
    settingsEpoch += 1;
    const previous = get().settings;
    const settings = { ...previous, ...patch };
    const persisted = { ...settings, enabled: false };
    persistQueue = persistQueue
      .then(
        () => sqliteClient.setSetting(KEY, persisted),
        () => sqliteClient.setSetting(KEY, persisted),
      )
      .catch((error: unknown) => {
        set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } });
      });
    set({
      settings,
      ...((patch.inputDevice !== undefined || patch.sttEnabled === false)
        ? { selfTest: null, inputLevel: { rms: 0, peak: 0, zeroPercent: 100, level: "NO_SIGNAL" as const } }
        : {}),
    });
    if (previous.enabled && (patch.sttEnabled !== undefined || patch.ttsEnabled !== undefined)) {
      void voiceApi.interrupt().then(() => voiceApi.loadRuntime(settings)).catch((error) => set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } }));
    }
  },
  enable: async () => {
    set({ busy: true });
    try {
      const settings = get().settings;
      try {
        await voiceApi.loadRuntime(settings);
      } catch (error) {
        const voiceError = errorValue(error);
        const sttUnavailable = settings.sttEnabled && ["STT_FAILED", "STT_MODEL_MISSING"].includes(voiceError?.code ?? "");
        if (!sttUnavailable || !settings.ttsEnabled) throw error;
        // Microphone diagnostics and TTS remain useful without Whisper. Load
        // the available output runtime and make the unavailable feature clear
        // instead of failing the whole voice subsystem.
        const fallback = { ...settings, sttEnabled: false };
        await voiceApi.loadRuntime(fallback);
        get().updateSettings({ sttEnabled: false });
      }
      const status = await voiceApi.enable();
      get().updateSettings({ enabled: true });
      set({ status: status ?? { ...idle, phase: "IDLE" } });
    } catch (error) {
      set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } });
    } finally {
      set({ busy: false });
    }
  },
  disable: async () => { set({ busy: true }); try { const status = await voiceApi.disable(); set({ status: status ?? idle, transcript: null, response: "" }); await voiceApi.unloadRuntime(); get().updateSettings({ enabled: false }); } finally { set({ busy: false }); } },
  testMicrophone: async (playBack) => { set({ busy: true, selfTest: null, status: { ...idle, phase: "LISTENING", microphoneActive: true }, inputLevel: { rms: 0, peak: 0, zeroPercent: 100, level: "NO_SIGNAL" } }); try { const selfTest = await voiceApi.microphoneSelfTest(get().settings.inputDevice, get().settings.outputDevice, playBack); set({ selfTest, inputLevel: selfTest.level, status: { ...idle, phase: selfTest.result.startsWith("PASS") ? "IDLE" : "FAILED", error: selfTest.result.startsWith("PASS") ? null : { code: selfTest.result === "FAIL_DEVICE_UNAVAILABLE" ? "DEVICE_DISCONNECTED" : "MIC_SELF_TEST_REQUIRED", message: selfTest.result.replaceAll("_", " ") } } }); } catch (error) { set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } }); } finally { set({ busy: false }); } },
  testVoiceOutput: async () => {
    set({ busy: true });
    const settings = get().settings;
    try {
      // TTS can be checked independently from Whisper/STT configuration.
      await voiceApi.loadRuntime({ ...settings, sttEnabled: false, ttsEnabled: true });
      set({ status: { ...idle, phase: "SPEAKING", playbackActive: true } });
      const message = settings.language === "it" ? "Sistema vocale GravityForge operativo." : "GravityForge voice system is online.";
      set({ status: await voiceApi.speak(message, settings) });
    } catch (error) {
      set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } });
    } finally {
      set({ busy: false });
    }
  },
  captureIntegrityTest: async () => { set({ busy: true, transcript: null }); try { const transcript = await voiceApi.captureIntegrityTest(get().settings); set({ transcript, status: { ...idle, phase: "IDLE" }, metrics: { speechEndToTranscriptMs: transcript.speechEndToTranscriptMs } }); } catch (error) { set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } }); } finally { set({ busy: false }); } },
  beginPushToTalk: async () => {
    if (!get().settings.enabled || !get().settings.sttEnabled || get().status.phase === "LISTENING") return;
    await voiceApi.interrupt(); set({ response: "", transcript: null, metrics: {} });
    try { set({ status: await voiceApi.startListening(get().settings.inputDevice) }); } catch (error) { set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } }); }
  },
  endPushToTalk: async () => {
    if (get().status.phase !== "LISTENING") return;
    set((state) => ({ status: { ...state.status, phase: "TRANSCRIBING", microphoneActive: false }, busy: true }));
    const totalStarted = performance.now();
    try {
      const transcript = await voiceApi.stopAndTranscribe(get().settings); set({ transcript, status: { ...idle, phase: "THINKING" }, metrics: { speechEndToTranscriptMs: transcript.speechEndToTranscriptMs } });
      if (isEmergencyCommand(transcript.text)) { await get().stopAgent(); return; }
      const dispatchedAt = performance.now(); let firstTokenAt: number | undefined;
      const epoch = ++speechEpoch; const utteranceId = globalThis.crypto?.randomUUID?.() ?? `voice-${Date.now()}`;
      let sentenceBuffer = ""; let streamQueue = Promise.resolve(); let streamed = false;
      const enqueueSpeech = (text: string, isFinal: boolean) => {
        if (epoch !== speechEpoch || !get().settings.ttsEnabled || !get().settings.autoSpeak) return;
        streamed ||= text.length > 0;
        if (!get().metrics.firstTtsAudioMs && text) set((state) => ({ status: { ...state.status, phase: "SPEAKING", playbackActive: true }, metrics: { ...state.metrics, firstTtsAudioMs: Math.round(performance.now() - dispatchedAt) } }));
        streamQueue = streamQueue.then(() => epoch === speechEpoch ? voiceApi.speakStreamChunk(utteranceId, text, isFinal, get().settings) : undefined);
      };
      const response = await dispatchVoiceText(transcript.text, () => { firstTokenAt = performance.now(); set((state) => ({ metrics: { ...state.metrics, transcriptToFirstTokenMs: Math.round(firstTokenAt! - dispatchedAt) } })); }, (delta) => {
        sentenceBuffer += delta;
        const split = takeSentences(sentenceBuffer); sentenceBuffer = split.remainder;
        split.sentences.forEach((sentence) => enqueueSpeech(sentence, false));
      });
      if (streamed || sentenceBuffer.trim()) { enqueueSpeech(sentenceBuffer.trim(), true); await streamQueue; }
      set((state) => ({ response, status: { ...state.status, phase: "IDLE" }, metrics: { ...state.metrics, transcriptToFirstTokenMs: state.metrics.transcriptToFirstTokenMs ?? Math.round(performance.now() - dispatchedAt), totalResponseMs: Math.round(performance.now() - totalStarted) } }));
      if (!streamed && response && get().settings.ttsEnabled && get().settings.autoSpeak) { const started = performance.now(); set((state) => ({ status: { ...state.status, phase: "SPEAKING", playbackActive: true }, metrics: { ...state.metrics, firstTtsAudioMs: Math.round(started - dispatchedAt) } })); try { set({ status: await voiceApi.speak(response, get().settings) }); } catch (error) { if ((errorValue(error)?.code ?? "") !== "VOICE_INTERRUPTED") set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } }); } }
    } catch (error) { set({ status: { ...idle, phase: "FAILED", error: errorValue(error) } }); }
    finally { set({ busy: false }); }
  },
  interruptSpeech: async () => { speechEpoch += 1; set({ status: await voiceApi.interrupt() }); },
  stopAgent: async () => { await voiceApi.interrupt(); if (useAgentStore.getState().mode === "ASK") await useModelStore.getState().cancel(); else await useAgentStore.getState().stop(); await useComputerStore.getState().stop(); set({ status: { ...idle, phase: "INTERRUPTED" }, busy: false }); },
}));
