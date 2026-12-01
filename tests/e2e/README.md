# GravityForge Opaque-Box E2E Test Suite

Standalone, zero-external-dependency ESM Node.js (`>=24.0.0`) E2E test infrastructure for GravityForge, decoupled from root `package.json` and `src-tauri/Cargo.toml`.

## Directory Layout

```
tests/e2e/
├── package.json                  # Standalone ESM package (zero third-party deps)
├── tsconfig.json                 # NodeNext type-check config for IDE/tsc validation
├── runner.mjs                    # CLI test runner (--tier, --all, --feature, --verify-suite, --json)
├── README.md                     # This guide
├── fixtures/                     # Shared opaque-box mocks & sandbox helpers (E2E-M1)
│   ├── test-contracts.mjs        # TIERS, FEATURES (F1..F22), defineTest/defineSuite, assertions, probers
│   ├── mock-llm-server.mjs       # Local OpenAI + Ollama + llama.cpp HTTP/SSE mock server
│   ├── mock-mcp-server.mjs       # Real local MCP JSON-RPC 2.0 server (stdio + HTTP)
│   ├── workspace-sandbox.mjs     # Temp workspaces, Git, SQLite WAL+FTS5, Vite, Chrome CDP, Cargo, espeak-ng
│   └── fixtures.selfcheck.mjs    # End-to-end fixture self-verification suite
├── helpers/                      # Milestone-scoped helpers (E2E-M2..M6)
└── suites/                       # Declarative opaque-box test suites (E2E-M2..M6)
    ├── tier1/                    # >=5 happy-path tests per feature (>=110 total)
    ├── tier2/                    # >=5 boundary/corner/negative tests per feature (>=110 total)
    ├── tier3/                    # Pairwise cross-feature combination tests (>=22 total)
    └── tier4/                    # Real-world end-to-end application workflows (>=11 total)
```

## CLI Usage

Run from repository root or via `npm --prefix tests/e2e`:

```bash
# Verify suite structure, duplicate IDs, fixture self-checks, and coverage counts
node --no-warnings tests/e2e/runner.mjs --verify-suite
npm --prefix tests/e2e run verify

# Enforce full TEST_INFRA.md count thresholds (exit 1 if <110 T1, <110 T2, <22 T3, <11 T4, or <5/feature)
node --no-warnings tests/e2e/runner.mjs --verify-suite --strict-thresholds

# Run fixture self-checks directly
node --no-warnings tests/e2e/fixtures/fixtures.selfcheck.mjs
npm --prefix tests/e2e run selfcheck

# List discovered tests (supports --tier, --feature, --tag, --json)
node --no-warnings tests/e2e/runner.mjs --list --json

# Run tests by tier, feature, or tag
node --no-warnings tests/e2e/runner.mjs --all
node --no-warnings tests/e2e/runner.mjs --tier 1 --feature F1,F2 --json
node --no-warnings tests/e2e/runner.mjs --tier 3,4 --timeout 60000 --bail
```

### Exit Codes
- `0`: All selected tests / verification checks passed.
- `1`: Test failure, timeout, structural/duplicate-ID error, fixture self-check failure, or `--strict-thresholds` failure.
- `2`: Invalid CLI arguments.

## Writing Tests (E2E-M2..M6)

Every test module under `tests/e2e/suites/tier{1,2,3,4}/**/*.test.mjs` must export `tests` (or `default`) using `defineSuite` / `defineTest` from `fixtures/test-contracts.mjs`:

```js
import { defineSuite, assertEqual } from "../../fixtures/test-contracts.mjs";

export const tests = defineSuite([
  {
    id: "F1-T1-01",
    tier: 1,
    feature: "F1",
    title: "ApprovalManager requires approval for MODERATE actions in AGENT mode",
    tags: ["security", "r1"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true });
      // ... opaque-box verification using sb, mock servers, cargo, or CDP browser ...
      assertEqual(sb.exists(".git"), true);
    },
  },
]);
```

### Test Context (`ctx`)
- `ctx.testId`, `ctx.tier`, `ctx.feature`, `ctx.features`, `ctx.title`, `ctx.timeoutMs`, `ctx.repoRoot`
- `ctx.createSandbox(options?)`: Creates an isolated temp workspace automatically cleaned up after the test (even on error or timeout).
- `ctx.createSqlite(options?)`: Creates an isolated WAL+FTS5 `node:sqlite` sandbox automatically cleaned up after the test.
- `ctx.registerCleanup(fn)`: Registers LIFO teardown callbacks executed in `finally`.
- `ctx.log(...args)`: Records per-test diagnostic log messages without polluting `--json` stdout.

## Shared Fixtures Reference

1. **`test-contracts.mjs`**:
   - Constants: `TIERS`, `FEATURES` (`F1`..`F22`), `FEATURE_NAMES`, `TIER_THRESHOLDS`.
   - Contracts: `defineTest`, `defineSuite`, `validateTestRegistry`.
   - Assertions: `assert`, `assertEqual`, `assertDeepEqual`, `assertIncludes`, `assertMatches`, `assertRejects`, `assertEventually`.
   - Probers: `findRepoRoot`, `probeHttp`, `probeCargo`, `probeSqlite`, `probeBrowser`.

2. **`mock-llm-server.mjs`**:
   - `startMockLlmServer({ mode: "agentic" | "non-agentic", strictCloud, requireApiKey, ... })`
   - OpenAI (`/v1/chat/completions`, `/chat/completions`, `/v1/models`, `/models`), Ollama (`/api/chat` JSON/NDJSON, `/api/tags`, `/api/show`), and llama.cpp (`/health`, `/props`).
   - Records request history (`getRequests()`, `waitForRequests()`, `clearRequests()`), multimodal `image_url` inspection (`hasImages`, `imageUrls`, `imagePartCount`), strict cloud rejection of `top_k`/`repetition_penalty` (`400`), SSE fragmented delta & indexed `tool_calls` streaming, and `enqueue({ retryAfterOnce, ... })` / `setFault(...)` fault injection.
   - CLI: `node --no-warnings tests/e2e/fixtures/mock-llm-server.mjs --port 0 --mode agentic --strict-cloud`.

3. **`mock-mcp-server.mjs`**:
   - Real JSON-RPC 2.0 MCP server supporting both stdio (`--stdio`) and HTTP (`startMockMcpServer` / `startMockMcpHttpServer` / `--http --port 0`).
   - Implements `initialize`, `notifications/initialized` (`202` on HTTP), `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/read`, and standard `-32700`/`-32600`/`-32601`/`-32602`/`-32603` errors.
   - Built-in tools: `echo_tool`, `add_numbers`, `fail_tool`, `slow_tool`, plus `registerTool(...)` and `getCalls()`.

4. **`workspace-sandbox.mjs`**:
   - `createWorkspaceSandbox`: temp dirs, safe path resolution, Git init/commands forced to `LC_ALL=C` + isolated config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_SYSTEM=/dev/null`).
   - `createSqliteSandbox`: `node:sqlite` `DatabaseSync` with WAL + FTS5 + `reopen()` + `sqlite3` CLI `queryCli()`.
   - `startViteServer`: ephemeral port on `127.0.0.1`, overrides `server.port: 1420` via `--port <port> --strictPort`, clean process-group teardown.
   - `launchBrowserSession` + `createTauriBrowserInitScript` + `launchStaticServer`: zero-dep headless Chrome CDP session over Node native `WebSocket` with Tauri v2 `window.__TAURI_INTERNALS__` + `window.__GF_E2E_TAURI__.emit(...)` shim and `localStorage` seeding.
   - `runCargoCheck` / `runCargoTest`: runs Cargo in `src-tauri/` without `--offline`.
   - `generateSpeechWav` / `detectAudioTools`: `espeak-ng` 22050 Hz 16-bit mono RIFF PCM WAV generator + PipeWire tool detection.
