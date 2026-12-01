# E2E Test Infra: GravityForge

## Test Philosophy
- Opaque-box, requirement-driven. Derived strictly from `ORIGINAL_REQUEST.md` and `PROJECT.md` (F1–F22, Interface Contracts, Acceptance Criteria) with zero dependency on private implementation internals.
- Methodology: Category-Partition + Boundary Value Analysis (BVA) + Pairwise Combinatorial Testing + Real-World Workload Testing.
- Progressive testability: Tier 1 tests use minimal, self-contained verification channels; Tier 4 exercises full multi-feature workflows via Playwright UI, Tauri/Rust harnesses, mock LLM/MCP servers, and voice benchmarks.

## Feature Inventory
| # | Feature | Source (requirement) | Tier 1 | Tier 2 | Tier 3 |
|---|---------|---------------------|:------:|:------:|:------:|
| 1 | F1 ApprovalManager AGENT+MODERATE | ORIGINAL_REQUEST R1 / PROJECT F1 | >=5 | >=5 | ✓ |
| 2 | F2 Extended Command Risk | ORIGINAL_REQUEST R1 / PROJECT F2 | >=5 | >=5 | ✓ |
| 3 | F3 `computer.open_app` Risk Policy | ORIGINAL_REQUEST R1 / PROJECT F3 | >=5 | >=5 | ✓ |
| 4 | F4 Turn-Aware Multi-Compaction | ORIGINAL_REQUEST R1 / PROJECT F4 | >=5 | >=5 | ✓ |
| 5 | F5 Dynamic Planning & Step Tracking | ORIGINAL_REQUEST R1 / PROJECT F5 | >=5 | >=5 | ✓ |
| 6 | F6 SQLite Persistence (`rusqlite`) | ORIGINAL_REQUEST R1 / PROJECT F6 | >=5 | >=5 | ✓ |
| 7 | F7 Multi-Instance AgentEngine Registry | PROJECT F7 (R2 hook) | >=5 | >=5 | ✓ |
| 8 | F8 Multimodal `ChatMessage` & Screenshot | ORIGINAL_REQUEST R2 / PROJECT F8 | >=5 | >=5 | ✓ |
| 9 | F9 Cross-Platform Computer Control | ORIGINAL_REQUEST R2 / PROJECT F9 | >=5 | >=5 | ✓ |
| 10 | F10 Multi-Model Local & Cloud Support | ORIGINAL_REQUEST R3 / PROJECT F10 | >=5 | >=5 | ✓ |
| 11 | F11 Agentic vs Non-Agentic Detection | ORIGINAL_REQUEST R3 / PROJECT F11 | >=5 | >=5 | ✓ |
| 12 | F12 Fast Cross-Platform Voice Pipeline | ORIGINAL_REQUEST R5 / PROJECT F12 | >=5 | >=5 | ✓ |
| 13 | F13 Live Voice Audio Telemetry | ORIGINAL_REQUEST R4/R5 / PROJECT F13 | >=5 | >=5 | ✓ |
| 14 | F14 Roadmap 1: Git UI & Tools | ORIGINAL_REQUEST R2 / PROJECT F14 | >=5 | >=5 | ✓ |
| 15 | F15 Roadmap 2: Diff/Changes Review UI | ORIGINAL_REQUEST R2 / PROJECT F15 | >=5 | >=5 | ✓ |
| 16 | F16 Roadmap 3: Browser Sidecar (Playwright) | ORIGINAL_REQUEST R2 / PROJECT F16 | >=5 | >=5 | ✓ |
| 17 | F17 Roadmap 4: Vision / OCR | ORIGINAL_REQUEST R2 / PROJECT F17 | >=5 | >=5 | ✓ |
| 18 | F18 Roadmap 5: Persistent Memory / RAG | ORIGINAL_REQUEST R2 / PROJECT F18 | >=5 | >=5 | ✓ |
| 19 | F19 Roadmap 6: Sub-agents | ORIGINAL_REQUEST R2 / PROJECT F19 | >=5 | >=5 | ✓ |
| 20 | F20 Roadmap 7: Plugins / MCP | ORIGINAL_REQUEST R2 / PROJECT F20 | >=5 | >=5 | ✓ |
| 21 | F21 Redesigned Daily-Use UI | ORIGINAL_REQUEST R4 / PROJECT F21 | >=5 | >=5 | ✓ |
| 22 | F22 Neural Network Visualizer (Startup) | ORIGINAL_REQUEST R4 / PROJECT F22 | >=5 | >=5 | ✓ |

## Test Architecture
- **Test runner**: `tests/e2e/runner.mjs` (Node.js v25+ ESM), invoked via:
  - `node tests/e2e/runner.mjs --tier 1`
  - `node tests/e2e/runner.mjs --tier 2`
  - `node tests/e2e/runner.mjs --tier 3`
  - `node tests/e2e/runner.mjs --tier 4`
  - `node tests/e2e/runner.mjs --all` (or default no-args runs all tiers 1–4)
  - `node tests/e2e/runner.mjs --verify-suite` (structural, count-threshold, and fixture health self-check)
  - Pass/fail semantics: Exit code `0` iff all selected tests pass (0 failures); non-zero exit code on any failure or timeout. Supports `--json` machine-readable report output.
- **Test case format**: Self-contained declarative test descriptors `{ id, tier, feature, title, tags, fn }` registered via `tests/e2e/fixtures/test-contracts.mjs`, executing against isolated temporary workspaces, SQLite databases, mock HTTP/SSE LLM endpoints, real local MCP stdio/HTTP test servers, Vite+Playwright browser sessions, and Rust `cargo test` / CLI / IPC boundary checks.
- **Directory layout**:
  ```
  tests/e2e/
  ├── package.json            # Standalone E2E deps/scripts (isolated from root package.json)
  ├── tsconfig.json
  ├── runner.mjs              # CLI test runner (--tier 1..4, --all, --feature, --verify-suite, --json)
  ├── README.md
  ├── fixtures/               # Shared opaque-box mocks & harness helpers (E2E-M1)
  │   ├── test-contracts.mjs
  │   ├── mock-llm-server.mjs
  │   ├── mock-mcp-server.mjs
  │   └── workspace-sandbox.mjs
  ├── helpers/                # Milestone-scoped test helpers
  └── suites/
      ├── tier1/              # >=5 happy-path tests per feature (>=110 total)
      ├── tier2/              # >=5 boundary/corner/negative tests per feature (>=110 total)
      ├── tier3/              # Pairwise cross-feature combination tests (>=22 total)
      └── tier4/              # Real-world end-to-end application workflows (>=11 total)
  ```

## Real-World Application Scenarios (Tier 4)
| # | Scenario | Features Exercised | Complexity |
|---|----------|--------------------|------------|
| 1 | Full-stack daily coding task with approval gate, planning & SQLite restart recovery | F1, F2, F4, F5, F6, F21 | High |
| 2 | Multi-provider switch (local Ollama agentic -> cloud OpenAI -> non-agentic fallback) | F10, F11, F21 | High |
| 3 | Multimodal screenshot -> Vision/OCR -> Browser Playwright verification workflow | F8, F9, F16, F17 | High |
| 4 | Git workflow + Diff/Changes review hunk accept/revert + workspace memory recall | F14, F15, F18, F21 | High |
| 5 | Parallel sub-agents with path leases & MCP plugin tool execution under risk policy | F1, F2, F7, F19, F20 | High |
| 6 | Voice-driven interaction + live 30–60 Hz telemetry + startup NeuralVisualizer animation | F12, F13, F21, F22 | High |
| 7 | Long multi-turn session triggering 3+ compactions with tool-call pairs + audit log check | F4, F5, F6 | Medium-High |
| 8 | Cross-platform desktop control & `open_app` safety enforcement (Linux Wayland/KDE + Win10/11) | F3, F9 | Medium |
| 9 | Browser sidecar navigation, form interaction, DOM capture, and clean shutdown | F16, F17, F21 | Medium |
| 10 | Persistent RAG workspace indexing across restarts + Git commit history query | F6, F14, F18 | Medium |
| 11 | Complete UI smoke & accessibility walkthrough across all 7 modules + neural canvas | F14–F22 | High |

## Coverage Thresholds
- Tier 1: >=5 per feature (>=110 total across F1–F22)
- Tier 2: >=5 per feature (>=110 total across F1–F22)
- Tier 3: >=22 pairwise cross-feature combinations across F1–F22
- Tier 4: >=11 realistic application scenarios
- Total minimum: >=253 test cases
