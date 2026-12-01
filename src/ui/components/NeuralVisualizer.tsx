import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";
import { useVoiceStore } from "../../voice/voiceStore";
import type { VoicePhase } from "../../voice/types";

interface VoiceAudioLevel {
  rms?: number;
  peak?: number;
  bands?: number[];
  phase?: VoicePhase;
}

const PHASE_LABELS: Record<VoicePhase, string> = {
  OFF: "Voice offline",
  IDLE: "Neural activity idle",
  LISTENING: "Listening",
  TRANSCRIBING: "Transcribing",
  THINKING: "Thinking",
  SPEAKING: "Speaking",
  INTERRUPTED: "Speech interrupted",
  FAILED: "Voice unavailable",
};

const POINTS = [
  [0.08, 0.26], [0.17, 0.68], [0.25, 0.42], [0.33, 0.16], [0.38, 0.78], [0.47, 0.52],
  [0.54, 0.22], [0.6, 0.73], [0.67, 0.43], [0.75, 0.14], [0.79, 0.76], [0.91, 0.48],
] as const;

const LINKS = [[0, 2], [0, 1], [1, 2], [1, 4], [2, 3], [2, 4], [2, 5], [3, 5], [3, 6],
  [4, 5], [4, 7], [5, 6], [5, 7], [5, 8], [6, 8], [6, 9], [7, 8], [7, 10], [8, 9],
  [8, 10], [8, 11], [9, 11], [10, 11]] as const;
const clampLevel=(value:unknown)=>typeof value==="number"&&Number.isFinite(value)?Math.max(0,Math.min(1,value)):0;
const isVoicePhase=(value:unknown):value is VoicePhase=>typeof value==="string"&&Object.prototype.hasOwnProperty.call(PHASE_LABELS,value);

export function NeuralVisualizer() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const liveLevel = useRef<{ rms: number; peak: number; bands: number[]; phase: VoicePhase }>({ rms: 0, peak: 0, bands: [], phase: "IDLE" });
  const statusPhase = useVoiceStore((state) => state.status?.phase ?? "OFF");
  const inputRms = useVoiceStore((state) => state.inputLevel.rms);
  const response = useVoiceStore((state) => state.response);

  useEffect(() => {
    liveLevel.current.phase = statusPhase;
    liveLevel.current.rms = statusPhase === "LISTENING" ? Math.max(inputRms, 0.08) : liveLevel.current.rms;
    if (response && statusPhase === "IDLE") liveLevel.current.peak = Math.max(liveLevel.current.peak, 0.12);
  }, [inputRms, response, statusPhase]);

  useEffect(() => {
    let active = true;
    let stopListening: (() => void) | undefined;
    void listen<VoiceAudioLevel>("voice-audio-level", (event) => {
      const payload = event.payload&&typeof event.payload==="object"?event.payload:{};
      liveLevel.current = {
        rms: clampLevel(payload.rms),
        peak: clampLevel(payload.peak),
        bands: Array.isArray(payload.bands)?payload.bands.slice(0,32).map(clampLevel):[],
        phase: isVoicePhase(payload.phase)?payload.phase:liveLevel.current.phase,
      };
    }).then((unlisten) => { if (!active) unlisten(); else stopListening = unlisten; });
    return () => { active = false; stopListening?.(); };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let animation = 0;
    let smoothedEnergy = 0;

    const draw = (time = 0) => {
      const rect = canvas.getBoundingClientRect();
      const ratio = Math.min(window.devicePixelRatio || 1, 2.5);
      const width = Math.max(1, Math.round(rect.width * ratio));
      const height = Math.max(1, Math.round(rect.height * ratio));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      const cssWidth = width / ratio;
      const cssHeight = height / ratio;
      const level = liveLevel.current;
      const phaseEnergy = level.phase === "SPEAKING" ? 0.62 : level.phase === "LISTENING" ? 0.38 : level.phase === "TRANSCRIBING" || level.phase === "THINKING" ? 0.25 : 0.06;
      const target = Math.max(phaseEnergy, level.rms, level.peak * 0.55);
      smoothedEnergy += (target - smoothedEnergy) * (target > smoothedEnergy ? 0.24 : 0.065);
      if (level.phase === "IDLE" || level.phase === "OFF") level.rms *= 0.88;

      const background = context.createLinearGradient(0, 0, cssWidth, cssHeight);
      background.addColorStop(0, "#101527");
      background.addColorStop(1, "#17112b");
      context.fillStyle = background;
      context.fillRect(0, 0, cssWidth, cssHeight);

      const positions = POINTS.map(([x, y], index) => {
        const motion = reducedMotion.matches ? 0 : (1.2 + smoothedEnergy * 2.8);
        return [x * cssWidth + Math.sin(time / 850 + index * 1.7) * motion, y * cssHeight + Math.cos(time / 920 + index * 1.3) * motion] as const;
      });
      context.lineWidth = 0.7 + smoothedEnergy * 0.8;
      for (const [from, to] of LINKS) {
        const band = level.bands[(from + to) % Math.max(level.bands.length, 1)] ?? smoothedEnergy;
        context.strokeStyle = `rgba(126, 112, 255, ${0.2 + smoothedEnergy * 0.35 + band * 0.18})`;
        context.beginPath();
        context.moveTo(...positions[from]);
        context.lineTo(...positions[to]);
        context.stroke();
      }
      positions.forEach(([x, y], index) => {
        const pulse = reducedMotion.matches ? 0 : Math.sin(time / 180 + index) * smoothedEnergy;
        const radius = 1.8 + smoothedEnergy * 2.2 + pulse * 0.5;
        context.fillStyle = index % 3 === 0 ? "#68e1cf" : index % 3 === 1 ? "#a799ff" : "#79a7ff";
        context.shadowColor = context.fillStyle;
        context.shadowBlur = 4 + smoothedEnergy * 10;
        context.beginPath();
        context.arc(x, y, radius, 0, Math.PI * 2);
        context.fill();
      });
      context.shadowBlur = 0;
      if (!reducedMotion.matches) animation = requestAnimationFrame(draw);
    };

    const redraw = () => { cancelAnimationFrame(animation); draw(performance.now()); };
    const observer = new ResizeObserver(redraw);
    observer.observe(canvas);
    reducedMotion.addEventListener("change", redraw);
    draw();
    return () => {
      cancelAnimationFrame(animation);
      observer.disconnect();
      reducedMotion.removeEventListener("change", redraw);
    };
  }, []);

  const label = PHASE_LABELS[statusPhase];
  return <figure className="neural-visualizer" data-phase={statusPhase.toLowerCase()}>
    <canvas ref={canvasRef} role="img" aria-label={`Neural voice visualizer. ${label}`} data-testid="neural-visualizer" />
    <figcaption><i aria-hidden="true" /><span>{label}</span></figcaption>
  </figure>;
}
