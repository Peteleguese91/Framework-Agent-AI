import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isDesktopRuntime } from "../platform/runtime";
import { sqliteClient } from "../storage";
import { useModelStore } from "../models/modelStore";
import type { AudioDevice, InputLevel, MicrophoneSelfTest, Transcript, VoiceAudioLevel, VoiceBenchmarkResult, VoiceHardwareRecommendation, VoiceSettings, VoiceStatus } from "./types";

const ttsConfig = (settings: VoiceSettings) => ({
  engine: settings.ttsEngine, executable: settings.ttsExecutable, modelPath: settings.ttsModelPath,
  configPath: settings.ttsConfigPath, voice: settings.ttsVoice, language: settings.language === "it" ? "it" : "en",
  outputDevice: settings.outputDevice, speechRate: settings.speechRate, volume: settings.volume,
});

const browserStatus = (phase: "IDLE" | "LISTENING" | "DISABLED" = "IDLE"): VoiceStatus => ({
  phase,
  enabled: phase !== "DISABLED",
  sttReady: true,
  ttsReady: typeof window !== "undefined" && "speechSynthesis" in window,
  microphoneActive: phase === "LISTENING",
  speaking: false,
  error: null,
} as unknown as VoiceStatus);

function pickBestVoice(langPrefix: string, preferredName?: string): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis.getVoices();
  if (preferredName) {
    const exact = voices.find((v) => v.name === preferredName);
    if (exact) return exact;
  }
  const matching = voices.filter((v) => v.lang.toLowerCase().startsWith(langPrefix));
  if (matching.length === 0) return null;
  const preferred = matching.find((v) =>
    /natural|neural|google|elsa|isabella|diego|cosimo|alice/i.test(v.name),
  );
  return preferred ?? matching[0];
}

const OPENAI_VOICES = new Set(["nova", "shimmer", "alloy", "echo", "fable", "onyx"]);
let currentAudio: HTMLAudioElement | null = null;

async function speakWithOpenAi(text: string, settings: VoiceSettings): Promise<boolean> {
  const voiceName = OPENAI_VOICES.has(settings.ttsVoice) ? settings.ttsVoice : "nova";
  const apiKey = typeof localStorage !== "undefined" ? localStorage.getItem("kiri.browserApiKey") : null;
  if (!apiKey || !apiKey.startsWith("sk-")) {
    return false;
  }

  try {
    const res = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "tts-1",
        input: text,
        voice: voiceName,
        speed: settings.speechRate || 1,
      }),
    });
    if (!res.ok) {
      console.error("[Kiri TTS] OpenAI TTS error:", res.status, await res.text().catch(() => ""));
      return false;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    if (currentAudio) {
      currentAudio.pause();
      currentAudio = null;
    }
    await new Promise<void>((resolve) => {
      const audio = new Audio(url);
      audio.volume = settings.volume ?? 1;
      currentAudio = audio;
      audio.onended = () => {
        URL.revokeObjectURL(url);
        if (currentAudio === audio) currentAudio = null;
        resolve();
      };
      audio.onerror = () => {
        URL.revokeObjectURL(url);
        if (currentAudio === audio) currentAudio = null;
        resolve();
      };
      void audio.play().catch(() => resolve());
    });
    return true;
  } catch {
    return false;
  }
}

async function speakInBrowser(text: string, settings: VoiceSettings): Promise<VoiceStatus> {
  if (await speakWithOpenAi(text, settings)) {
    return browserStatus("idle");
  }
  return new Promise((resolve) => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      resolve(browserStatus("IDLE"));
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    const langPrefix = settings.language === "it" ? "it" : "en";
    utterance.lang = settings.language === "it" ? "it-IT" : "en-US";
    const bestVoice = pickBestVoice(langPrefix, settings.ttsVoice);
    if (bestVoice) utterance.voice = bestVoice;
    utterance.pitch = 1.05;
    utterance.rate = settings.speechRate || 1.02;
    utterance.volume = settings.volume ?? 1;
    utterance.onend = () => resolve(browserStatus("IDLE"));
    utterance.onerror = () => resolve(browserStatus("IDLE"));
    window.speechSynthesis.speak(utterance);
  });
}

let browserRecognition: {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
} | null = null;
let browserTranscript = "";
let browserRecDone: Promise<string> | null = null;

function startBrowserRecognition(): void {
  const SpeechRec =
    (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown })
      .SpeechRecognition ||
    (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
  if (!SpeechRec) return;

  browserTranscript = "";
  const rec = new SpeechRec() as NonNullable<typeof browserRecognition>;
  rec.lang = "it-IT";
  rec.interimResults = false;
  rec.maxAlternatives = 1;

  browserRecDone = new Promise<string>((resolve) => {
    rec.onresult = (event) => {
      browserTranscript = event.results[0]?.[0]?.transcript?.trim() ?? "";
    };
    rec.onerror = () => resolve(browserTranscript);
    rec.onend = () => {
      browserRecognition = null;
      resolve(browserTranscript);
    };
  });

  browserRecognition = rec;
  rec.start();
}

export const voiceApi = {
  status: () => isDesktopRuntime() ? invoke<VoiceStatus>("voice_status") : Promise.resolve(browserStatus("IDLE")),
  devices: async () => {
    if (isDesktopRuntime()) return invoke<AudioDevice[]>("voice_devices");
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return [];
    let list = await navigator.mediaDevices.enumerateDevices();
    const hasLabels = list.some((d) => (d.kind === "audioinput" || d.kind === "audiooutput") && d.label);
    if (!hasLabels && navigator.mediaDevices.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
        list = await navigator.mediaDevices.enumerateDevices();
      } catch {
        /* Permission denied or unavailable */
      }
    }
    return list
      .filter((d) => d.kind === "audioinput" || d.kind === "audiooutput")
      .map((d, idx) => ({
        id: d.deviceId || `device-${idx}`,
        name: d.label || (d.kind === "audioinput" ? `Microfono ${idx + 1}` : `Altoparlante ${idx + 1}`),
        kind: d.kind === "audioinput" ? "input" : "output",
        category: d.kind === "audioinput" ? "Microphone" : "Speaker",
        available: true,
        isDefault: d.deviceId === "default",
      })) as unknown as AudioDevice[];
  },
  hardwareRecommendation: () =>
    isDesktopRuntime()
      ? invoke<VoiceHardwareRecommendation>("voice_hardware_recommendation")
      : Promise.resolve({ tier: "GREEN", canRunLocalVoice: true, totalMemoryGib: 8, availableMemoryGib: 8, cpuThreads: navigator.hardwareConcurrency || 4, supportedGpu: false, advisory: "Web Speech API (Browser)" } as unknown as VoiceHardwareRecommendation),
  enable: () => isDesktopRuntime() ? invoke<VoiceStatus>("voice_enable") : Promise.resolve(browserStatus("IDLE")),
  disable: () => {
    if (!isDesktopRuntime()) {
      if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
      return Promise.resolve(browserStatus("DISABLED"));
    }
    return invoke<VoiceStatus>("voice_disable");
  },
  startListening: (inputDevice: string) => {
    if (isDesktopRuntime()) return invoke<VoiceStatus>("voice_start_listening", { inputDevice });
    startBrowserRecognition();
    return Promise.resolve(browserStatus("LISTENING"));
  },
  microphoneSelfTest: (inputDevice: string, outputDevice: string, playBack: boolean) =>
    invoke<MicrophoneSelfTest>("voice_microphone_self_test", { inputDevice, outputDevice, playBack }),
  onInputLevel: (callback: (level: InputLevel) => void) =>
    isDesktopRuntime() ? listen<InputLevel>("voice-input-level", (event) => callback(event.payload)) : Promise.resolve(() => {}),
  onAudioLevel: (callback: (level: VoiceAudioLevel) => void) =>
    isDesktopRuntime() ? listen<VoiceAudioLevel>("voice-audio-level", (event) => callback(event.payload)) : Promise.resolve(() => {}),
  stopAndTranscribe: async (settings: VoiceSettings) => {
    if (isDesktopRuntime()) {
      return invoke<Transcript>("voice_stop_and_transcribe", { config: {
        executable: settings.sttExecutable, modelPath: settings.sttModelPath, language: settings.language,
        vadThreshold: settings.vadThreshold, minimumSpeechMs: settings.minimumSpeechMs, silenceTimeoutMs: settings.silenceTimeoutMs, diagnosticMode: settings.diagnosticMode, diagnosticDirectory: settings.diagnosticDirectory, useVad: settings.useVad,
      } });
    }
    if (browserRecognition) {
      browserRecognition.stop();
    }
    const text = browserRecDone ? await Promise.race([browserRecDone, new Promise<string>((r) => setTimeout(() => r(browserTranscript), 1200))]) : browserTranscript;
    return {
      text,
      languageRequested: settings.language,
      detectedLanguage: settings.language,
      modelName: "browser-speech",
      speechEndToTranscriptMs: 100,
      captureSessionId: "browser",
      rawCaptureHash: "",
      postResampleHash: "",
      whisperInputHash: "",
      diagnosticFiles: [],
      audio: {
        inputSampleRate: 16000,
        inputChannels: 1,
        processedSampleRate: 16000,
        level: text ? 0.5 : 0,
        rms: text ? 0.05 : 0,
        peak: text ? 0.2 : 0,
        silencePercent: text ? 0 : 100,
      },
    } as unknown as Transcript;
  },
  captureIntegrityTest: (settings: VoiceSettings) => invoke<Transcript>("voice_capture_integrity_test", { inputDevice: settings.inputDevice, outputDevice: settings.outputDevice, config: {
    executable: settings.sttExecutable, modelPath: settings.sttModelPath, language: settings.language,
    vadThreshold: settings.vadThreshold, minimumSpeechMs: settings.minimumSpeechMs, silenceTimeoutMs: settings.silenceTimeoutMs, diagnosticMode: settings.diagnosticMode, diagnosticDirectory: settings.diagnosticDirectory, useVad: settings.useVad,
  } }),
  speak: (text: string, settings: VoiceSettings) =>
    isDesktopRuntime() ? invoke<VoiceStatus>("voice_speak", { text, config: ttsConfig(settings) }) : speakInBrowser(text, settings),
  speakStreamChunk: (utteranceId: string, text: string, isFinal: boolean, settings: VoiceSettings) =>
    isDesktopRuntime()
      ? invoke<void>("voice_speak_stream_chunk", { utteranceId, text, isFinal, config: ttsConfig(settings) })
      : speakInBrowser(text, settings).then(() => undefined),
  benchmark: (promptText?: string) => invoke<VoiceBenchmarkResult>("voice_benchmark", { promptText }),
  interrupt: () => {
    if (!isDesktopRuntime()) {
      if (currentAudio) {
        currentAudio.pause();
        currentAudio = null;
      }
      if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
      return Promise.resolve(browserStatus("IDLE"));
    }
    return invoke<VoiceStatus>("voice_interrupt");
  },
  loadRuntime: (settings: VoiceSettings) =>
    isDesktopRuntime()
      ? invoke("voice_runtime_load", { stt: settings.sttEnabled ? { executable: settings.sttExecutable, modelPath: settings.sttModelPath, language: settings.language, vadThreshold: settings.vadThreshold, minimumSpeechMs: settings.minimumSpeechMs, silenceTimeoutMs: settings.silenceTimeoutMs, diagnosticMode: settings.diagnosticMode, diagnosticDirectory: settings.diagnosticDirectory, useVad: settings.useVad } : null, tts: settings.ttsEnabled ? { engine: settings.ttsEngine, executable: settings.ttsExecutable, modelPath: settings.ttsModelPath, configPath: settings.ttsConfigPath, voice: settings.ttsVoice, language: settings.language === "it" ? "it" : "en", outputDevice: settings.outputDevice, speechRate: settings.speechRate, volume: settings.volume } : null })
      : Promise.resolve(),
  unloadRuntime: () => isDesktopRuntime() ? invoke("voice_runtime_unload") : Promise.resolve(),
};
