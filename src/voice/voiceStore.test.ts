// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const voiceApiMock = vi.hoisted(() => ({
  status: vi.fn(),
  devices: vi.fn(),
  hardwareRecommendation: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
  startListening: vi.fn(),
  microphoneSelfTest: vi.fn(),
  onInputLevel: vi.fn().mockResolvedValue(() => {}),
  stopAndTranscribe: vi.fn(),
  captureIntegrityTest: vi.fn(),
  speak: vi.fn(),
  interrupt: vi.fn().mockResolvedValue({ phase: "IDLE", microphoneActive: false, playbackActive: false, error: null }),
  loadRuntime: vi.fn().mockResolvedValue(undefined),
  unloadRuntime: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./voiceApi", () => ({ voiceApi: voiceApiMock }));

import { sqliteClient } from "../storage";
import { DEFAULT_VOICE_SETTINGS } from "./types";
import { loadVoiceSettings, parseVoiceSettings, useVoiceStore } from "./voiceStore";

async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("voice privacy settings", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await sqliteClient.setSetting("gravityforge.voice.v1", null);
    voiceApiMock.status.mockResolvedValue({
      phase: "OFF",
      microphoneActive: false,
      playbackActive: false,
      error: null,
    });
    voiceApiMock.devices.mockResolvedValue([
      {
        id: "mic-1",
        name: "Studio Mic",
        isDefault: true,
        kind: "input",
        category: "Microphone",
        mediaClass: "Audio/Source",
        sampleSpecification: "s16le 1ch 48000Hz",
        profile: "default",
        activePort: "analog-input",
        muted: false,
        volumePercent: 100,
        available: true,
        hardwareId: "hw-mic-1",
      },
    ]);
    voiceApiMock.hardwareRecommendation.mockResolvedValue({
      totalMemoryGib: 16,
      cpuThreads: 8,
      supportedGpu: false,
      recommendedProfile: "LOW_RESOURCE",
    });
    voiceApiMock.enable.mockResolvedValue({
      phase: "IDLE",
      microphoneActive: false,
      playbackActive: false,
      error: null,
    });
    voiceApiMock.speak.mockResolvedValue({
      phase: "IDLE",
      microphoneActive: false,
      playbackActive: false,
      error: null,
    });
    useVoiceStore.setState({ settings: DEFAULT_VOICE_SETTINGS });
  });

  it("always restores with the microphone disabled", () => {
    const stored = JSON.stringify({ ...DEFAULT_VOICE_SETTINGS, enabled: true, inputDevice: "mic" });
    expect(loadVoiceSettings({ getItem: () => stored })).toMatchObject({ enabled: false, inputDevice: "mic" });
    expect(parseVoiceSettings({ ...DEFAULT_VOICE_SETTINGS, enabled: true, inputDevice: "mic" })).toMatchObject({
      enabled: false,
      inputDevice: "mic",
    });
  });

  it("falls back safely on malformed settings", () => expect(loadVoiceSettings({ getItem: () => "{" }).enabled).toBe(false));

  it("keeps voice optional while exposing independent modules", () => {
    const settings = loadVoiceSettings({ getItem: () => null });
    expect(settings).toMatchObject({ enabled: false, sttEnabled: true, ttsEnabled: true, resourceProfile: "LOW_RESOURCE" });
  });

  it("tests AI voice output without loading Whisper", async () => {
    await useVoiceStore.getState().testVoiceOutput();
    expect(voiceApiMock.loadRuntime).toHaveBeenCalledWith(expect.objectContaining({ sttEnabled: false, ttsEnabled: true }));
    expect(voiceApiMock.speak).toHaveBeenCalledWith("GravityForge voice system is online.", expect.any(Object));
    expect(useVoiceStore.getState().status.phase).toBe("IDLE");
  });

  it("keeps microphone diagnostics and TTS available when Whisper is missing", async () => {
    voiceApiMock.loadRuntime
      .mockRejectedValueOnce({ code: "STT_FAILED", message: "whisper-cli executable is missing" })
      .mockResolvedValueOnce(undefined);
    await useVoiceStore.getState().enable();
    expect(voiceApiMock.loadRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ sttEnabled: false, ttsEnabled: true }));
    expect(useVoiceStore.getState().settings).toMatchObject({ enabled: true, sttEnabled: false, ttsEnabled: true });
    expect(useVoiceStore.getState().status.phase).toBe("IDLE");
  });

  it("persists voice settings to sqlite and always re-hydrates with enabled=false", async () => {
    await useVoiceStore.getState().initialize();
    await useVoiceStore.getState().enable();
    useVoiceStore.getState().updateSettings({ language: "it", speechRate: 1.25 });
    await flushAsync();

    expect(useVoiceStore.getState().settings.enabled).toBe(true);
    expect(await sqliteClient.getSetting("gravityforge.voice.v1")).toMatchObject({
      enabled: false,
      language: "it",
      speechRate: 1.25,
    });

    useVoiceStore.setState({ settings: DEFAULT_VOICE_SETTINGS });
    await useVoiceStore.getState().initialize();
    expect(useVoiceStore.getState().settings).toMatchObject({
      enabled: false,
      language: "it",
      speechRate: 1.25,
      inputDevice: "mic-1",
    });
  });
});
