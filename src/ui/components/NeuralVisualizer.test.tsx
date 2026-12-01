import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "../../voice/voiceStore";
import { NeuralVisualizer } from "./NeuralVisualizer";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(vi.fn())) }));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  useVoiceStore.setState((state) => ({ ...state, status: { phase: "IDLE", microphoneActive: false, playbackActive: false, error: null } }));
});
afterEach(cleanup);

describe("NeuralVisualizer", () => {
  it("mounts an accessible neural canvas immediately", () => {
    render(<NeuralVisualizer />);
    expect(screen.getByRole("img", { name: /neural voice visualizer.*idle/i })).toBeTruthy();
    expect(screen.getByText("Neural activity idle")).toBeTruthy();
  });

  it("announces reactive voice phases", () => {
    useVoiceStore.setState((state) => ({ ...state, status: { ...state.status, phase: "SPEAKING", playbackActive: true } }));
    render(<NeuralVisualizer />);
    expect(screen.getByRole("img", { name: /speaking/i })).toBeTruthy();
    expect(screen.getByText("Speaking")).toBeTruthy();
  });
});
