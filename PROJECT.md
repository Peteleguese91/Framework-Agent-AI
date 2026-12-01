# Project: GravityForge

## Overview
GravityForge is a cross-platform (Linux Fedora/Nobara KDE Plasma Wayland + GNOME/X11, and Windows 10/11) desktop AI workspace built with Tauri v2 (Rust backend) and React 19 + TypeScript (frontend). This project applies all security, context, planning, and SQLite persistence fixes (R1), implements multimodal vision, cross-platform computer control, and all 7 roadmap modules (R2), adds multi-model local/cloud support with automatic agentic vs non-agentic detection (R3), redesigns the UI around simplicity with a startup voice-reactive neural network visualizer (R4), and upgrades the voice department for low-latency cross-platform speech interaction (R5).

**Integrity Constraint:** All core logic MUST be original — NO copying code from existing open-source projects.

---

## Architecture
- **Backend (`src-tauri/src/`)**: Tauri v2 Rust core managing:
  - `db/`: SQLite (`rusqlite` bundled, WAL mode, FTS5) single source of truth for sessions, messages, tasks, steps, audit logs, settings, provider profiles, and memory/RAG chunks.
  - `terminal/`, `filesystem/`, `workspace/`: Workspace-confined tools & PTY/exec with unified `DANGEROUS`/`MODERATE`/`SAFE` risk policy.
  - `model/`, `local_runtime/`: OpenAI-compatible + Ollama + LM Studio HTTP/SSE client, multimodal `ChatMessage`, provider capability probing, and bundled `llama-server` supervision (`--parallel` support).
  - `computer/`: OS-abstracted (`linux.rs` Wayland portal/KWin/X11, `windows.rs` Win32/DXGI) screen/window capture, synthetic input, and `open_app` risk enforcement.
  - `voice/`: Cross-platform `cpal` audio capture/playback, resident STT, sentence-streaming TTS, barge-in interrupt, and 30–60 Hz `voice-audio-level` telemetry.
  - Roadmap modules: `git/`, `browser/` (Playwright Node stdio sidecar), `vision/` (multimodal + OCR), `memory/` (FTS5 + hybrid RAG), `mcp/` (MCP stdio/HTTP client & plugin manager).
- **Frontend (`src/`)**:
  - `src/storage/`: Typed Tauri IPC persistence client replacing `localStorage`.
  - `src/agent/`: Multi-instance `AgentEngine`, turn-aware `ContextBuilder` with token estimation & multi-compaction, dynamic model-driven planner, `ApprovalManager`, `commandRisk`, `ToolRegistry`, `SubagentManager`.
  - `src/models/`: Multi-provider config, API key wiring, capability probe & agentic/non-agentic strategy.
  - `src/voice/`: Streamlined voice store, sentence-stream TTS hook, live audio telemetry store.
  - `src/modules/`: Dedicated APIs, stores, and views for `git`, `diff`, `browser`, `vision`, `memory`, `subagents`, `mcp`.
  - `src/ui/` & `src/app/`: Redesigned daily-use desktop shell featuring the startup `<canvas>` `NeuralVisualizer` reactive to AI speech.

---

## Feature Inventory
Every feature from Phase 0 Survey and `ORIGINAL_REQUEST.md` is assigned to a milestone:

| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| F1 | ApprovalManager AGENT+MODERATE | `requiresApproval("AGENT", "MODERATE")` returns `true`; Rust backend defense-in-depth enforcement | M1 | R1, Survey E1 |
| F2 | Extended Command Risk | `DANGEROUS` classification in TS & Rust for `perl`, `ruby`, `awk`, `env`, `xargs`, `find -exec`, `curl`, `wget`, `dd`, `mv`, `git push --force` (+ flag variants) | M1 | R1, Survey E1/E2 |
| F3 | `computer.open_app` Risk Policy | Apply `analyzeCommandRisk` / Rust dangerous-command check to `computer.open_app` + cross-platform `PATH`/`PATHEXT` resolution | M1 | R1, Survey E1/E2 |
| F4 | Turn-Aware Multi-Compaction | Preserve `assistant(toolCalls)` / `tool(toolCallId)` pairs atomically, prevent duplicate `system` messages, token estimation + multi-compaction | M1 | R1, Survey E1 |
| F5 | Dynamic Planning & Step Tracking | Model-driven plan creation/updates (`plan.*`); steps advance only on genuine verified completion | M1 | R1, Survey E1 |
| F6 | SQLite Persistence (`rusqlite`) | Real SQLite (`rusqlite` bundled) for sessions, tasks, steps, audit logs, settings; migrate off `localStorage` | M1 | R1, Survey E1/E2 |
| F7 | Multi-Instance AgentEngine Registry | Replace singleton `engine` in `agentStore.ts` with `Map<taskId, AgentEngine>` for concurrent tasks & sub-agents | M1 | R2 hook, Survey E1 |
| F8 | Multimodal `ChatMessage` & Screenshot | Text+image content parts in Rust/TS `ChatMessage`; `computer.screenshot` produces resized base64 data URL (`modelVisible: true`) | M2 | R2, Survey E1/E2 |
| F9 | Cross-Platform Computer Control | Linux (Wayland portal/KDE/GNOME/X11) + Windows 10/11 (Win32 `SendInput`, capture, window ops); `ashpd` Linux-gated | M2 | R2, Survey E2 |
| F10 | Multi-Model Local & Cloud Support | Expose `gravityforge-local`, `ollama`, `lm-studio`, `openai-compatible` (cloud) with per-profile API keys & provider-safe payloads | M2 | R3, Survey E1/E2 |
| F11 | Agentic vs Non-Agentic Detection | Automatic `model_probe_capabilities` across local & cloud providers + coherent dual-mode handling | M2 | R3, Survey E1/E2 |
| F12 | Fast Cross-Platform Voice Pipeline | `cpal` Linux/Windows audio, resident STT, sentence-streaming TTS, no duplicate resample, no mandatory 5s startup mic test, latency benchmark | M3 | R5, Survey E2 |
| F13 | Live Voice Audio Telemetry | 30–60 Hz `voice-audio-level` (`mic` & `tts` RMS/peak/frequency bands) emitted for UI visualizer | M3 | R4/R5, Survey E2/E3 |
| F14 | Roadmap 1: Git UI & Tools | Git status/diff/stage/unstage/commit/branches/log/push/pull backend, `git.*` tools, Git UI panel | M4 | R2, Survey E3 |
| F15 | Roadmap 2: Diff/Changes Review UI | Workspace-wide modified files, unified diff vs HEAD/pre-edit snapshot, hunk/file accept & revert | M4 | R2, Survey E3 |
| F16 | Roadmap 3: Browser Sidecar (Playwright) | Supervised Node Playwright JSON-RPC stdio sidecar, lifecycle cleanup, `browser.*` tools, Browser UI | M4 | R2, Survey E1/E2/E3 |
| F17 | Roadmap 4: Vision / OCR | Image pipeline + cross-platform OCR (`vision.ocr` / `vision.analyze`), structured text/bbox results, Vision UI | M4 | R2, Survey E2/E3 |
| F18 | Roadmap 5: Persistent Memory / RAG | SQLite FTS5 + hybrid embeddings, workspace indexer, `ContextBuilder` auto-retrieval, `memory.*` tools, Memory UI | M4 | R2, Survey E1/E2/E3 |
| F19 | Roadmap 6: Sub-agents | Isolated child `AgentEngine` tasks, SQLite hierarchy, path leases, `--parallel` runtime, `subagent.*` tools, Sub-agents UI | M4 | R2, Survey E1/E2/E3 |
| F20 | Roadmap 7: Plugins / MCP | MCP client (stdio + HTTP), dynamic `ToolRegistry` (`mcp.<server>.<tool>`), plugin manifest gate, test MCP server, MCP UI | M4 | R2, Survey E1/E2/E3 |
| F21 | Redesigned Daily-Use UI | Simple, intuitive, responsive UI integrating all 7 modules, multi-model UI, and streamlined voice controls | M5 | R4, Survey E3 |
| F22 | Neural Network Visualizer (Startup) | `<canvas>` interconnected dot-network visible at startup, reacting in real time to AI speech output | M5 | R4, Survey E3 |
| F23 | Opaque-Box E2E Test Suite | Requirement-driven 4-tier E2E test suite (`TEST_INFRA.md`, `TEST_READY.md`) covering F1–F22 | E2E Track | Dual Track |
| F24 | Final Verification, Judge & Benchmark | Pass 100% E2E Tiers 1–4 + Tier 5 adversarial hardening + Agent-as-Judge UI rubric + Voice benchmark + Integrity check | M6 | Final Milestone |

---

## Milestones

| # | Name | Scope | Dependencies | Status |
|---|------|-------|-------------|--------|
| M1 | Security, SQLite, Context & Planning (R1) | F1–F7 + `npm install` + foundational Rust crates (`rusqlite`, `image`, `cpal`) + `voice` module split prep | none | IN_PROGRESS (M1-A DONE; recovery conv: 874ee0b2-da90-4c9e-9b7f-19e257d383da) |
| M2 | Multi-Model, Agentic Detection & Cross-Platform Multimodal (R2/R3) | F8–F11 (`model/mod.rs`, `local_runtime`, `computer/{mod,linux,windows}`, `src/models`, `src/computer`) | M1 | PLANNED |
| M3 | Fast Cross-Platform Voice Department (R5 + R4 telemetry) | F12–F13 (`src-tauri/src/voice/`, `src/voice/`, latency benchmark) | M1 | PLANNED |
| M4 | 7 Roadmap Modules (Compound Milestone -> Sub-orchestrator) | F14–F20 (Git, Diff Review, Browser Playwright, Vision/OCR, Memory/RAG, Sub-agents, Plugin/MCP) | M1, M2 | PLANNED |
| M5 | Redesigned UI & Voice-Reactive Neural Visualizer (R4) | F21–F22 (Complete UI redesign, startup `<canvas>` neural visualizer, module & voice/model UI integration) | M1, M2, M3, M4 | PLANNED |
| E2E | Opaque-Box E2E Testing Track (Parallel Track) | F23 (`TEST_INFRA.md`, Tiers 1–4 tests, `TEST_READY.md`) | none (independent) | IN_PROGRESS (E2E-M1 DONE; recovery conv: 8691c162-899e-483a-b658-10fb3fbce6fc) |
| M6 | Final Milestone: E2E Pass, Tier 5, UI Judge & Voice Benchmark | F24 (Tiers 1–4 pass -> Tier 5 Challenger hardening -> Agent-as-Judge UI rubric -> Voice benchmark -> Integrity) | M5, E2E | PLANNED |

---

## Interface Contracts

### 1. SQLite Storage IPC (`src-tauri/src/db/` ↔ `src/storage/`)
- `db_create_session(title?, workspace_root?) -> SessionRecord`
- `db_list_sessions(limit?, offset?) -> SessionRecord[]`
- `db_get_session(session_id) -> SessionDetail` (includes messages, tasks, steps)
- `db_save_message(session_id, task_id?, message) -> MessageRecord`
- `db_save_task(task: AgentTask) -> void`
- `db_update_plan_steps(task_id, steps: PlanStep[]) -> void`
- `db_append_audit(entry: AuditLogInput) -> AuditLogEntry`
- `db_query_audit(filter?) -> AuditLogEntry[]`
- `db_get_setting(key) -> Option<Value>` / `db_set_setting(key, value) -> void`
- `db_save_provider_profile(profile) -> void` / `db_list_provider_profiles() -> ProviderProfile[]`
- `db_set_provider_api_key(profile_id, api_key) -> void` / `db_has_provider_api_key(profile_id) -> bool`

### 2. Multimodal `ChatMessage` & Screenshot (`src-tauri/src/model/` ↔ `src/models/` ↔ `src/agent/`)
- TypeScript `ChatMessage.content`: `string | ChatContentPart[] | null` where `ChatContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" | "auto" } }`
- Rust `MessageContent`: `#[serde(untagged)] enum MessageContent { Text(String), Parts(Vec<ContentPart>) }`
- `computer.screenshot` response JSON: `{ path, uri, format, width, height, mimeType, base64DataUrl, modelVisible: true, verification }`

### 3. Model Capability Probing & Non-Agentic Strategy (`src-tauri/src/model/` ↔ `src/models/`)
- `model_probe_capabilities(config: ProviderConfig, profile_id?: string) -> ModelCapabilitiesResult`:
  `{ supportsChat, supportsStreaming, supportsTools, toolChoiceMode: "auto" | "required" | "none", supportsVision, supportsReasoning, agenticMode: "agentic" | "non-agentic", detectedVia, details }`
- Provider payload rules: `top_k` and `repetition_penalty` MUST ONLY be serialized for local/llama-cpp/ollama backends when explicitly supported, NEVER sent to strict `openai-compatible` cloud endpoints.

### 4. Voice Events & Commands (`src-tauri/src/voice/` ↔ `src/voice/` ↔ `NeuralVisualizer`)
- Existing 14 `voice_*` commands preserved + `voice_benchmark(prompt_text?) -> VoiceBenchmarkResult` + `voice_speak_stream_chunk(utterance_id, text, is_final) -> void`
- Event `"voice-audio-level"`: `{ source: "mic" | "tts", rms: number, peak: number, bands: number[], phase: VoicePhase, timestampMs: number }` emitted at 30–60 Hz whenever capturing OR speaking TTS.

### 5. ToolRegistry & Roadmap Module Hooks (`src/agent/toolRegistry.ts` ↔ `src/modules/**`)
- `ToolRegistry` supports `register(tool)`, `registerMany(tools)`, `unregisterByPrefix(prefix)`.
- Tool namespaces: `fs.*`, `terminal.exec`, `computer.*`, `plan.*`, `git.*`, `browser.*`, `vision.*`, `memory.*`, `subagent.*`, `mcp.<server>.<tool>`.
- `AgentEngineOptions` accepts optional `memoryRetriever`, `onStopHooks[]`, `subagentSpawner`, and `contextWindow` / `maxOutputTokens`.

### 6. `src-tauri/src/lib.rs` & `Cargo.toml` Coordination Rule
- **Wave 1 (M1)** owns `src-tauri/Cargo.toml` (adds `rusqlite` bundled, `image`, `cpal`, plus prepares `src-tauri/src/voice/mod.rs` and `db/mod.rs`) and `src-tauri/src/lib.rs` for M1 commands (`db_*`) + `voice_speak_stream_chunk` / `voice_benchmark` stubs.
- **Wave 2**: **M2** owns `model/`, `local_runtime/`, `computer/`, `src/models/`, `src/computer/`, `src/agent/modelTurn.ts` (and registers `model_probe_capabilities` in `lib.rs` if needed); **M3** owns `src-tauri/src/voice/**` and `src/voice/**` (strictly zero overlap with M2!).
- **Wave 3 (M4)** owns `src-tauri/src/{git,browser,vision,memory,mcp}/**`, `sidecars/browser-worker/**`, `src/agent/subagentManager.ts`, `src/modules/**`, and registers M4 commands in `lib.rs` & any M4 Cargo deps (`git2` optional or `git` CLI).
- **Wave 4 (M5)** owns all UI layout/styling/panel components (`index.html`, `src/app/`, `src/ui/`, `src/agent/AgentPanel.tsx`, `src/models/ModelSettings.tsx`, `src/voice/VoicePanel.tsx`, etc.).

---

## Code Layout
- `src-tauri/src/db/` — SQLite persistence & migrations (M1)
- `src-tauri/src/terminal/` — Terminal PTY/exec & extended commandRisk (M1)
- `src-tauri/src/filesystem/` & `src-tauri/src/workspace/` — Workspace & FS tools + SQLite settings (M1)
- `src-tauri/src/model/` & `src-tauri/src/local_runtime/` — Multi-model, multimodal, capability probe, `--parallel` (M2)
- `src-tauri/src/computer/` — Cross-platform `mod.rs`, `linux.rs`, `windows.rs` (M2)
- `src-tauri/src/voice/` — Cross-platform `cpal` + resident STT + streaming TTS + telemetry (M3)
- `src-tauri/src/{git,browser,vision,memory,mcp}/` — Roadmap backend modules (M4)
- `sidecars/browser-worker/` — Playwright supervised Node.js sidecar (M4)
- `src/storage/` — Frontend SQLite IPC client (M1)
- `src/agent/` — Core engine, approval, commandRisk, contextBuilder, toolRegistry, subagentManager (M1/M2/M4)
- `src/models/`, `src/computer/`, `src/voice/` — Domain APIs & Zustand stores (M2/M3)
- `src/modules/{git,diff,browser,vision,memory,subagents,mcp}/` — Roadmap module stores, APIs, UI views (M4)
- `src/ui/`, `src/app/` — Redesigned shell, design system, `NeuralVisualizer` canvas (M5)
- `tests/e2e/` — Opaque-box E2E test suite Tiers 1–4 + Tier 5 adversarial tests (E2E Track / M6)
