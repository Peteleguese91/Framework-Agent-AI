import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { useAgentStore } from "../../agent/agentStore";
import { useModelStore } from "../../models/modelStore";
import { useWorkspaceStore } from "../../project/workspaceStore";
import { useVoiceStore } from "../../voice/voiceStore";
import { LaunchButton } from "./LaunchButton";

const TAU = Math.PI * 2;
const phaseEnergy: Record<string, number> = {
  OFF: 0.08,
  IDLE: 0.12,
  LISTENING: 0.6,
  TRANSCRIBING: 0.45,
  THINKING: 0.52,
  SPEAKING: 1,
  INTERRUPTED: 0.25,
  FAILED: 0.35,
};

type OperationKind =
  | "speaking"
  | "listening"
  | "writing"
  | "planning"
  | "acting"
  | "verifying"
  | "waiting"
  | "failed"
  | "completed"
  | "idle";

interface OperationPalette {
  line: THREE.Color;
  hot: THREE.Color;
  energy: number;
  speed: number;
  label: string;
}

const PALETTES: Record<OperationKind, OperationPalette> = {
  speaking: { line: new THREE.Color("#22d3ee"), hot: new THREE.Color("#cffafe"), energy: 0.96, speed: 1.55, label: "SPEAKING" },
  listening: { line: new THREE.Color("#f43f5e"), hot: new THREE.Color("#ffe4e6"), energy: 0.68, speed: 1.2, label: "LISTENING" },
  writing: { line: new THREE.Color("#10b981"), hot: new THREE.Color("#d1fae5"), energy: 0.74, speed: 1.45, label: "WRITING" },
  planning: { line: new THREE.Color("#8b5cf6"), hot: new THREE.Color("#ede9fe"), energy: 0.58, speed: 1.1, label: "PLANNING" },
  acting: { line: new THREE.Color("#f97316"), hot: new THREE.Color("#ffedd5"), energy: 0.82, speed: 1.5, label: "ACTING" },
  verifying: { line: new THREE.Color("#38bdf8"), hot: new THREE.Color("#e0f2fe"), energy: 0.62, speed: 1.25, label: "VERIFYING" },
  waiting: { line: new THREE.Color("#f59e0b"), hot: new THREE.Color("#fef3c7"), energy: 0.3, speed: 0.7, label: "AWAITING INPUT" },
  failed: { line: new THREE.Color("#ef4444"), hot: new THREE.Color("#fee2e2"), energy: 0.55, speed: 1.3, label: "ERROR" },
  completed: { line: new THREE.Color("#22c55e"), hot: new THREE.Color("#dcfce7"), energy: 0.36, speed: 0.9, label: "COMPLETED" },
  idle: { line: new THREE.Color("#ff9a3d"), hot: new THREE.Color("#ffe6c2"), energy: 0.24, speed: 0.85, label: "STANDBY" },
};

function resolveOperation(voicePhase: string, generating: boolean, taskStatus?: string): OperationKind {
  if (voicePhase === "SPEAKING") return "speaking";
  if (voicePhase === "LISTENING") return "listening";
  if (voicePhase === "TRANSCRIBING" || voicePhase === "THINKING") return "planning";
  if (generating) return "writing";
  switch (taskStatus) {
    case "PLANNING":
      return "planning";
    case "RUNNING":
      return "acting";
    case "VERIFYING":
      return "verifying";
    case "WAITING_USER":
    case "PAUSED":
      return "waiting";
    case "FAILED":
      return "failed";
    case "COMPLETED":
      return "completed";
    default:
      return "idle";
  }
}

const TRACE_VS = `
  attribute float aProgress;
  attribute float aSeed;
  varying float vProgress;
  varying float vSeed;
  varying float vDepth;
  void main() {
    vProgress = aProgress;
    vSeed = aSeed;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vDepth = clamp((-mvPosition.z - 2.0) / 3.5, 0.0, 1.0);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const TRACE_FS = `
  uniform float uTime;
  uniform float uEnergy;
  uniform float uSpeed;
  uniform float uOpacity;
  uniform vec3 uColor;
  uniform vec3 uHot;
  varying float vProgress;
  varying float vSeed;
  varying float vDepth;
  void main() {
    float headPos = fract(uTime * (0.24 + vSeed * 0.26) * uSpeed + vSeed * 7.3);
    float dist = fract(headPos - vProgress);
    float tail = pow(smoothstep(0.72, 0.0, dist), 1.6);
    float head = smoothstep(0.07, 0.0, dist);
    float baseLine = 0.085 + (1.0 - vDepth) * 0.095;
    float alpha = (baseLine + tail * (0.55 + uEnergy * 0.3) + head * 0.65) * uOpacity;
    vec3 col = mix(uColor, uHot, clamp(head * 0.92 + tail * 0.4, 0.0, 1.0));
    gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.96));
  }
`;

const STAR_VS = `
  attribute float aSize;
  attribute float aSeed;
  attribute vec3 aStarColor;
  uniform float uTime;
  varying float vAlpha;
  varying vec3 vColor;
  void main() {
    vColor = aStarColor;
    float twinkle = 0.55 + 0.45 * sin(uTime * (0.8 + aSeed * 1.8) + aSeed * 40.0);
    vAlpha = twinkle * (0.35 + aSeed * 0.55);
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = aSize * (12.0 / max(1.0, -mvPosition.z));
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const STAR_FS = `
  varying float vAlpha;
  varying vec3 vColor;
  void main() {
    vec2 uv = gl_PointCoord - vec2(0.5);
    float d = length(uv);
    if (d > 0.5) discard;
    float falloff = exp(-d * d * 20.0);
    // Keep star intensity <= 0.24 so UnrealBloomPass (threshold 0.28) leaves them crisp
    gl_FragColor = vec4(vColor * 0.24, vAlpha * falloff);
  }
`;

function buildStarfield(count = 650): THREE.BufferGeometry {
  const rand = seededRandom(909);
  const positions = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const seeds = new Float32Array(count);
  const colors = new Float32Array(count * 3);
  const cool = new THREE.Color("#dbeafe");
  const warm = new THREE.Color("#fde68a");
  const pure = new THREE.Color("#f8fafc");

  for (let i = 0; i < count; i += 1) {
    const z = -2.5 - rand() * 18;
    const spread = Math.abs(z) * 0.85;
    positions[i * 3] = (rand() * 2 - 1) * spread;
    positions[i * 3 + 1] = (rand() * 2 - 1) * spread * 0.65;
    positions[i * 3 + 2] = z;
    sizes[i] = 0.9 + rand() * 1.9;
    seeds[i] = rand();
    const c = i % 5 === 0 ? warm : i % 3 === 0 ? cool : pure;
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
  geo.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 1));
  geo.setAttribute("aStarColor", new THREE.BufferAttribute(colors, 3));
  return geo;
}

function seededRandom(seed: number): () => number {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function buildOrganicTracesAndSparks(
  count: number,
  radiusMin: number,
  radiusMax: number,
  segmentsPerTrace: number,
  seedOffset: number,
  sparkOut?: { pos: number[]; size: number[]; seed: number[] },
): THREE.BufferGeometry {
  const rand = seededRandom(seedOffset);
  const positions: number[] = [];
  const progresses: number[] = [];
  const seeds: number[] = [];

  for (let i = 0; i < count; i += 1) {
    const seed = rand();
    const radius = radiusMin + rand() * (radiusMax - radiusMin);
    const axis = new THREE.Vector3(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).normalize();
    const ref = Math.abs(axis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const u = new THREE.Vector3().crossVectors(axis, ref).normalize();
    const v = new THREE.Vector3().crossVectors(axis, u).normalize();
    const startAngle = rand() * TAU;
    const span = 0.7 + rand() * 1.15;
    const wobbleAmp = 0.06 + rand() * 0.14;
    const wobbleFreq = 2 + Math.floor(rand() * 3);

    const pts: THREE.Vector3[] = [];
    for (let s = 0; s <= segmentsPerTrace; s += 1) {
      const t = s / segmentsPerTrace;
      const ang = startAngle + t * span;
      const p = new THREE.Vector3()
        .addScaledVector(u, Math.cos(ang))
        .addScaledVector(v, Math.sin(ang))
        .addScaledVector(axis, Math.sin(t * Math.PI * wobbleFreq) * wobbleAmp)
        .normalize()
        .multiplyScalar(radius);
      pts.push(p);
    }

    for (let s = 0; s < segmentsPerTrace; s += 1) {
      const a = pts[s];
      const b = pts[s + 1];
      positions.push(a.x, a.y, a.z, b.x, b.y, b.z);
      progresses.push(s / segmentsPerTrace, (s + 1) / segmentsPerTrace);
      seeds.push(seed, seed);
    }

    if (sparkOut) {
      for (const idx of [0, Math.floor(segmentsPerTrace * 0.5), segmentsPerTrace]) {
        const sp = pts[idx];
        sparkOut.pos.push(sp.x, sp.y, sp.z);
        sparkOut.size.push(idx === segmentsPerTrace ? 3.2 : 1.8 + rand() * 1.4);
        sparkOut.seed.push(seed);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("aProgress", new THREE.Float32BufferAttribute(progresses, 1));
  geo.setAttribute("aSeed", new THREE.Float32BufferAttribute(seeds, 1));
  return geo;
}

function buildRingSegments(
  rings: Array<{ radius: number; y: number; arcs: number; span: number; tiltX?: number; tiltZ?: number }>,
  stepsPerArc = 32,
  seedOffset = 77,
): THREE.BufferGeometry {
  const rand = seededRandom(seedOffset);
  const positions: number[] = [];
  const progresses: number[] = [];
  const seeds: number[] = [];

  for (const cfg of rings) {
    const euler = new THREE.Euler(cfg.tiltX ?? 0, 0, cfg.tiltZ ?? 0);
    for (let a = 0; a < cfg.arcs; a += 1) {
      const seed = rand();
      const start = (TAU * a) / cfg.arcs + rand() * 0.6;
      const pts: THREE.Vector3[] = [];
      for (let s = 0; s <= stepsPerArc; s += 1) {
        const t = s / stepsPerArc;
        const ang = start + t * cfg.span;
        const p = new THREE.Vector3(Math.cos(ang) * cfg.radius, cfg.y, Math.sin(ang) * cfg.radius).applyEuler(euler);
        pts.push(p);
      }
      for (let s = 0; s < stepsPerArc; s += 1) {
        const p0 = pts[s];
        const p1 = pts[s + 1];
        positions.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
        progresses.push(s / stepsPerArc, (s + 1) / stepsPerArc);
        seeds.push(seed, seed);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("aProgress", new THREE.Float32BufferAttribute(progresses, 1));
  geo.setAttribute("aSeed", new THREE.Float32BufferAttribute(seeds, 1));
  return geo;
}

export function JarvisCore() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pointer = useRef({ x: 0, y: 0, active: false });
  const signal = useRef<{ phase: string; rms: number; op: OperationKind; scan: number }>({
    phase: "OFF",
    rms: 0,
    op: "idle",
    scan: 0,
  });
  const [scan, setScan] = useState(0);
  const workspace = useWorkspaceStore((state) => state.workspace);
  const workspaceLoading = useWorkspaceStore((state) => state.loading);
  const workspaceError = useWorkspaceStore((state) => state.error);
  const choose = useWorkspaceStore((state) => state.choose);
  const connection = useModelStore((state) => state.connection);
  const generating = useModelStore((state) => state.generating);
  const model = useModelStore((state) => state.settings.model);
  const task = useAgentStore((state) => state.task);
  const voicePhase = useVoiceStore((state) => state.status?.phase ?? "OFF");
  const rms = useVoiceStore((state) => state.inputLevel.rms);

  const operation = resolveOperation(voicePhase, generating, task?.status);

  useEffect(() => {
    signal.current = { ...signal.current, op: operation, scan };
  }, [operation, scan]);

  useEffect(() => {
    if (voicePhase !== "OFF" || signal.current.phase === "OFF") {
      signal.current = { ...signal.current, phase: voicePhase, rms };
    }
  }, [rms, voicePhase]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    const internals = (window as Window & { __TAURI_INTERNALS__?: { transformCallback?: unknown } }).__TAURI_INTERNALS__;
    if (typeof internals?.transformCallback !== "function") return () => { active = false; };
    void listen<{ phase?: string; rms?: number; peak?: number }>("voice-audio-level", ({ payload }) => {
      const nextRms = Math.max(
        typeof payload?.rms === "number" ? payload.rms : 0,
        (typeof payload?.peak === "number" ? payload.peak : 0) * 0.55,
      );
      const nextPhase = typeof payload?.phase === "string" ? payload.phase : signal.current.phase;
      signal.current = {
        ...signal.current,
        phase: nextPhase,
        rms: Math.max(0, Math.min(1, nextRms)),
      };
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Guard for jsdom/headless test environments without WebGL
    const testCtx = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (!testCtx) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    } catch {
      return;
    }

    renderer.setClearColor(0x030408, 1);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.94;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 50);
    camera.position.set(0, 0.15, 5.3);

    const composer = new EffectComposer(renderer);
    const renderPass = new RenderPass(scene, camera);
    const bloomPass = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.78, 0.54, 0.22);
    const outputPass = new OutputPass();
    composer.addPass(renderPass);
    composer.addPass(bloomPass);
    composer.addPass(outputPass);

    const sharedLine = new THREE.Color("#ff9a3d");
    const sharedHot = new THREE.Color("#ffe6c2");

    const makeTraceMat = (opacity: number) =>
      new THREE.ShaderMaterial({
        vertexShader: TRACE_VS,
        fragmentShader: TRACE_FS,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: { value: 0 },
          uEnergy: { value: 0.24 },
          uSpeed: { value: 0.85 },
          uOpacity: { value: opacity },
          uColor: { value: sharedLine },
          uHot: { value: sharedHot },
        },
      });

    const root = new THREE.Group();
    scene.add(root);

    // 0. Deep Space 3D Starfield
    const starGeo = buildStarfield(650);
    const starMat = new THREE.ShaderMaterial({
      vertexShader: STAR_VS,
      fragmentShader: STAR_FS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 } },
    });
    const starField = new THREE.Points(starGeo, starMat);
    scene.add(starField);

    // 1. Layer: `iris` — concentric rings in the center
    const irisGeo = buildRingSegments(
      [
        { radius: 0.24, y: 0, arcs: 2, span: 2.3, tiltX: 0.3, tiltZ: 0.2 },
        { radius: 0.34, y: 0, arcs: 3, span: 1.5, tiltX: -0.45, tiltZ: -0.15 },
      ],
      28,
      101,
    );
    const irisMat = makeTraceMat(0.75);
    const irisMesh = new THREE.LineSegments(irisGeo, irisMat);
    root.add(irisMesh);

    const sparkAcc = { pos: [] as number[], size: [] as number[], seed: [] as number[] };

    // 2. Layer: `inner` — dense curved traces on inner sphere
    const innerGeo = buildOrganicTracesAndSparks(44, 0.46, 0.64, 18, 202, sparkAcc);
    const innerMat = makeTraceMat(0.84);
    const innerMesh = new THREE.LineSegments(innerGeo, innerMat);
    root.add(innerMesh);

    // 3. Layer: `shell` — dense overlapping curved traces on main sphere
    const shellGeo = buildOrganicTracesAndSparks(115, 0.86, 0.98, 20, 7, sparkAcc);
    const shellMat = makeTraceMat(0.92);
    const shellMesh = new THREE.LineSegments(shellGeo, shellMat);
    root.add(shellMesh);

    // Hot sparkling nodes along the traces
    const traceSparkGeo = new THREE.BufferGeometry();
    traceSparkGeo.setAttribute("position", new THREE.Float32BufferAttribute(sparkAcc.pos, 3));
    traceSparkGeo.setAttribute("aSize", new THREE.Float32BufferAttribute(sparkAcc.size, 1));
    traceSparkGeo.setAttribute("aSeed", new THREE.Float32BufferAttribute(sparkAcc.seed, 1));
    const traceSparkColors = new Float32Array(sparkAcc.seed.length * 3);
    for (let i = 0; i < sparkAcc.seed.length; i += 1) {
      traceSparkColors[i * 3] = 1.0;
      traceSparkColors[i * 3 + 1] = 0.88;
      traceSparkColors[i * 3 + 2] = 0.62;
    }
    traceSparkGeo.setAttribute("aStarColor", new THREE.BufferAttribute(traceSparkColors, 3));
    const traceSparkMat = new THREE.ShaderMaterial({
      vertexShader: STAR_VS,
      fragmentShader: `
        varying float vAlpha;
        varying vec3 vColor;
        void main() {
          vec2 uv = gl_PointCoord - vec2(0.5);
          float d = length(uv);
          if (d > 0.5) discard;
          float glow = exp(-d * d * 18.0);
          gl_FragColor = vec4(vColor * glow * 1.15, vAlpha * glow);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 } },
    });
    const traceSparks = new THREE.Points(traceSparkGeo, traceSparkMat);
    shellMesh.add(traceSparks);

    // 4. Layer: `caps` — rich layered top & bottom polar cap bands
    const capsGeo = buildRingSegments(
      [
        { radius: 0.92, y: 0.58, arcs: 4, span: 1.3 },
        { radius: 0.8, y: 0.72, arcs: 4, span: 1.2 },
        { radius: 0.64, y: 0.86, arcs: 3, span: 1.45 },
        { radius: 0.45, y: 0.98, arcs: 2, span: 1.9 },
        { radius: 0.92, y: -0.58, arcs: 4, span: 1.3 },
        { radius: 0.8, y: -0.72, arcs: 4, span: 1.2 },
        { radius: 0.64, y: -0.86, arcs: 3, span: 1.45 },
        { radius: 0.45, y: -0.98, arcs: 2, span: 1.9 },
      ],
      28,
      303,
    );
    const capsMat = makeTraceMat(0.86);
    const capsMesh = new THREE.LineSegments(capsGeo, capsMat);
    root.add(capsMesh);

    // 5. Layer: `band` — thick, luminous 12-strand equatorial band
    const bandRings = Array.from({ length: 12 }, (_, idx) => ({
      radius: 1.1 + idx * 0.016,
      y: (idx - 5.5) * 0.01,
      arcs: 4,
      span: 1.45 + (idx % 3) * 0.25,
      tiltX: 0.16,
      tiltZ: -0.14,
    }));
    const bandGeo = buildRingSegments(bandRings, 36, 404);
    const bandMat = makeTraceMat(0.95);
    const bandMesh = new THREE.LineSegments(bandGeo, bandMat);
    root.add(bandMesh);

    // 6. Layer: `streak` — signature bright diagonal streak
    const streakGeo = new THREE.BufferGeometry();
    streakGeo.setAttribute(
      "position",
      new THREE.Float32BufferAttribute([-0.92, -0.78, 0.42, 0.92, 0.78, -0.42], 3),
    );
    streakGeo.setAttribute("aProgress", new THREE.Float32BufferAttribute([0, 1], 1));
    streakGeo.setAttribute("aSeed", new THREE.Float32BufferAttribute([0.35, 0.35], 1));
    const streakMat = makeTraceMat(1.0);
    const streakMesh = new THREE.LineSegments(streakGeo, streakMat);
    root.add(streakMesh);

    // 7. Layer: `arcs` — large faint outer arcs
    const arcsGeo = buildRingSegments(
      [
        { radius: 1.48, y: 0, arcs: 4, span: 0.95, tiltX: 0.55, tiltZ: 0.3 },
        { radius: 1.54, y: 0, arcs: 3, span: 1.1, tiltX: -0.45, tiltZ: -0.5 },
      ],
      36,
      505,
    );
    const arcsMat = makeTraceMat(0.38);
    const arcsMesh = new THREE.LineSegments(arcsGeo, arcsMat);
    root.add(arcsMesh);

    const allMaterials = [irisMat, innerMat, shellMat, capsMat, bandMat, streakMat, arcsMat];
    const allGeometries = [irisGeo, innerGeo, shellGeo, capsGeo, bandGeo, streakGeo, arcsGeo, starGeo, traceSparkGeo];

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let energy = 0.24;
    let speedFactor = 0.85;
    let elapsed = 0;
    let last = performance.now();

    const resizeRenderer = () => {
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      renderer.setPixelRatio(dpr);
      renderer.setSize(width, height, false);
      composer.setPixelRatio(dpr);
      composer.setSize(width, height);
      bloomPass.resolution.set(width, height);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    };

    const draw = (time: number) => {
      const state = signal.current;
      const palette = PALETTES[state.op] ?? PALETTES.idle;
      const targetEnergy = Math.max(palette.energy, phaseEnergy[state.phase] ?? 0.08, Math.min(1, state.rms * 2.4));
      energy += (targetEnergy - energy) * (targetEnergy < energy ? 0.14 : 0.25);
      speedFactor += (palette.speed - speedFactor) * 0.08;

      sharedLine.lerp(palette.line, 0.08);
      sharedHot.lerp(palette.hot, 0.08);

      const dt = Math.min(0.04, (time - last) * 0.001);
      last = time;
      elapsed += dt;

      const scanAge = state.scan > 0 ? Math.min(1, (time - state.scan) / 1200) : 1;
      const scanPulse = scanAge < 1 ? Math.sin(scanAge * Math.PI) * 0.6 : 0;

      for (const mat of allMaterials) {
        mat.uniforms.uTime.value = elapsed;
        mat.uniforms.uEnergy.value = energy + scanPulse;
        mat.uniforms.uSpeed.value = speedFactor;
      }
      starMat.uniforms.uTime.value = elapsed;
      traceSparkMat.uniforms.uTime.value = elapsed;
      starField.rotation.y = elapsed * 0.008 + (pointer.current.active ? pointer.current.x * 0.05 : 0);
      starField.rotation.x = pointer.current.active ? -pointer.current.y * 0.035 : 0;

      bloomPass.strength = 0.72 + energy * 0.45 + scanPulse * 0.45;

      const breathe =
        state.op === "listening"
          ? 0.94 - Math.sin(elapsed * 3.2) * 0.04
          : 1 + Math.sin(elapsed * 1.5) * 0.02 + energy * 0.06;
      root.scale.setScalar(breathe);

      const targetTiltX = pointer.current.active ? pointer.current.y * 0.22 : 0.08;
      const targetTiltY = pointer.current.active ? pointer.current.x * 0.28 : 0;
      root.rotation.x += (targetTiltX - root.rotation.x) * 0.06;
      root.rotation.z += (-targetTiltY * 0.25 - root.rotation.z) * 0.06;

      shellMesh.rotation.y += dt * 0.22 * speedFactor;
      innerMesh.rotation.y -= dt * 0.34 * speedFactor;
      irisMesh.rotation.z += dt * 0.45 * speedFactor;
      bandMesh.rotation.y += dt * 0.38 * speedFactor;
      capsMesh.rotation.y -= dt * 0.26 * speedFactor;
      streakMesh.rotation.y += dt * 0.55 * speedFactor;
      arcsMesh.rotation.y += dt * 0.14 * speedFactor;

      composer.render();
      if (!reduced.matches) frame = requestAnimationFrame(draw);
    };

    const resize = new ResizeObserver(() => {
      resizeRenderer();
    });
    resize.observe(canvas);
    window.addEventListener("resize", resizeRenderer);
    resizeRenderer();
    draw(performance.now());

    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      window.removeEventListener("resize", resizeRenderer);
      for (const g of allGeometries) g.dispose();
      for (const m of allMaterials) m.dispose();
      starMat.dispose();
      traceSparkMat.dispose();
      composer.dispose();
      renderer.dispose();
    };
  }, []);

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    pointer.current = {
      x: ((event.clientX - rect.left) / rect.width) * 2 - 1,
      y: ((event.clientY - rect.top) / rect.height) * 2 - 1,
      active: true,
    };
    event.currentTarget.style.setProperty("--hud-x", `${event.clientX - rect.left}px`);
    event.currentTarget.style.setProperty("--hud-y", `${event.clientY - rect.top}px`);
  };

  const projectFiles = Array.isArray(workspace?.projectMap) ? workspace.projectMap.length : workspace?.projectMap.totalFiles ?? 0;
  const state = task?.status ?? (connection === "connected" ? "READY" : "STANDBY");
  const voiceActive = ["LISTENING", "TRANSCRIBING", "THINKING", "SPEAKING"].includes(voicePhase);
  const opLabel = PALETTES[operation].label;
  const energyPct = Math.round(Math.max(rms, PALETTES[operation].energy, phaseEnergy[voicePhase] ?? 0) * 100);

  return (
    <div
      className={`jarvis-home op-${operation} ${voiceActive ? "voice-reactive" : ""} phase-${voicePhase.toLowerCase()}`}
      onPointerMove={move}
      onPointerLeave={() => { pointer.current.active = false; }}
    >
      <div className="hud-grid" aria-hidden="true" />
      <div className="neural-visualizer neural-core-visualizer">
        <canvas
          ref={canvasRef}
          className="jarvis-canvas"
          aria-label={`Kiri 3D holographic core. Operation ${opLabel}. System ${state}. Voice ${voicePhase}.`}
        />
      </div>
      <button className="jarvis-core-hit" aria-label="Run neural scan" onClick={() => setScan(performance.now())} />
      <div className="hud-bracket hud-bracket-a" aria-hidden="true" />
      <div className="hud-bracket hud-bracket-b" aria-hidden="true" />
      <header className="hud-bar hud-bar-top">
        <section className="hud-pill hud-card-system">
          <div className="hud-brand-row">
            <h1>KIRI</h1>
            <small>AI CORE</small>
            {workspace ? <span className="hud-workspace-tag">{workspace.name}</span> : null}
          </div>
          <div className="hud-status-line">
            <i className={connection} />
            <span>{model || "NO MODEL"} · {connection.toUpperCase()}</span>
          </div>
        </section>
        <section className="hud-pill hud-card-telemetry" aria-label="Live telemetry">
          <dl className="hud-telemetry-row">
            <div><dt>CORE</dt><dd>{state}</dd></div>
            <div><dt>VOICE</dt><dd>{voicePhase}</dd></div>
            <div><dt>FILES</dt><dd>{projectFiles}</dd></div>
          </dl>
        </section>
      </header>
      <footer className="hud-bar hud-bar-bottom">
        <section className="hud-pill hud-card-task">
          <div className="hud-task-line">
            <strong>{task?.goal ?? "SYSTEM READY"}</strong>
            <span className="hud-matrix-badge">{opLabel} · {String(energyPct).padStart(2, "0")}%</span>
          </div>
          <p className={!task && workspaceError ? "hud-error-text" : undefined}>
            {task
              ? `${task.iteration} cycles · ${task.toolCalls.length} tool calls`
              : workspaceError ?? "Select a workspace or issue a directive."}
          </p>
        </section>
        {!workspace ? (
          <LaunchButton
            label={workspaceLoading ? "INITIALIZING…" : "INITIALIZE WORKSPACE"}
            className="hud-launch-cta"
            disabled={workspaceLoading}
            onClick={() => void choose()}
          />
        ) : null}
      </footer>
    </div>
  );
}
