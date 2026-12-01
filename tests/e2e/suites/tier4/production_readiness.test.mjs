import fs from "node:fs";
import path from "node:path";
import { assert, defineSuite } from "../../fixtures/test-contracts.mjs";

function read(ctx, relativePath) {
  return fs.readFileSync(path.join(ctx.repoRoot, relativePath), "utf8");
}

function exists(ctx, relativePath) {
  return fs.existsSync(path.join(ctx.repoRoot, relativePath));
}

export const tests = defineSuite([
  {
    id: "F21-T4-01", tier: 4, feature: "F21", title: "Release scripts expose repeatable quality gates", tags: ["tier4", "release"],
    async fn(ctx) {
      const pkg = JSON.parse(read(ctx, "package.json"));
      for (const name of ["build", "lint", "test:unit", "test:rust", "test:e2e", "verify:e2e", "verify"]) {
        assert(typeof pkg.scripts?.[name] === "string" && pkg.scripts[name].length > 0, `Missing npm script ${name}`);
      }
      assert(pkg.scripts["verify:e2e"].includes("--strict-thresholds"), "E2E verification must enforce thresholds");
    },
  },
  {
    id: "F21-T4-02", tier: 4, feature: "F21", title: "Production build has a hardened desktop identity and CSP", tags: ["tier4", "release", "security"],
    async fn(ctx) {
      const config = JSON.parse(read(ctx, "src-tauri/tauri.conf.json"));
      assert(config.productName === "GravityForge", "Unexpected product name");
      assert(/^([a-z0-9-]+\.){2,}[a-z0-9-]+$/.test(config.identifier), "Desktop identifier must be reverse-DNS");
      assert(config.app?.security?.csp?.includes("default-src 'self'"), "A restrictive CSP is required");
      assert(config.bundle?.active === true && config.bundle.targets.length > 0, "Desktop bundles must be enabled");
    },
  },
  {
    id: "F21-T4-03", tier: 4, feature: "F21", title: "Critical desktop modules are wired into the Tauri command surface", tags: ["tier4", "integration"],
    async fn(ctx) {
      const lib = read(ctx, "src-tauri/src/lib.rs");
      for (const command of ["git_status", "git_diff", "mcp_list_tools", "vision_ocr", "db_search_memory", "computer_execute", "voice_benchmark"]) {
        assert(lib.includes(command), `Tauri command not registered: ${command}`);
      }
    },
  },
  {
    id: "F21-T4-04", tier: 4, feature: "F21", title: "Daily-use shell exposes all principal work areas", tags: ["tier4", "ui"],
    async fn(ctx) {
      const shell = read(ctx, "src/app/App.tsx") + read(ctx, "src/ui/layout/TopBar.tsx") + read(ctx, "src/terminal/BottomPanel.tsx");
      for (const label of ["Git changes", "Memory RAG and MCP plugins", "VISION", "BROWSER", "TERMINAL"]) {
        assert(shell.toLowerCase().includes(label.toLowerCase()), `Principal UI destination is not discoverable: ${label}`);
      }
    },
  },
  {
    id: "F21-T4-05", tier: 4, feature: "F21", title: "Browser automation ships as an explicit sidecar package", tags: ["tier4", "browser"],
    async fn(ctx) {
      assert(exists(ctx, "sidecars/browser-worker/index.mjs"), "Browser worker entrypoint missing");
      const pkg = JSON.parse(read(ctx, "sidecars/browser-worker/package.json"));
      assert(pkg.dependencies?.playwright, "Browser worker must declare Playwright");
      assert(pkg.scripts?.start?.includes("index.mjs"), "Browser worker needs a start script");
    },
  },
  {
    id: "F22-T4-01", tier: 4, feature: "F22", title: "Neural visualizer is rendered and accessibility-aware", tags: ["tier4", "ui", "accessibility"],
    async fn(ctx) {
      const topBar = read(ctx, "src/ui/layout/TopBar.tsx");
      const visualizer = read(ctx, "src/ui/components/NeuralVisualizer.tsx");
      assert(topBar.includes("NeuralVisualizer"), "Visualizer is not mounted in the application shell");
      assert(visualizer.includes("prefers-reduced-motion"), "Visualizer must respect reduced motion");
      assert(visualizer.includes("devicePixelRatio"), "Visualizer canvas must support HiDPI displays");
    },
  },
  {
    id: "F22-T4-02", tier: 4, feature: "F22", title: "Voice telemetry drives the neural visualizer", tags: ["tier4", "voice", "telemetry"],
    async fn(ctx) {
      const visualizer = read(ctx, "src/ui/components/NeuralVisualizer.tsx");
      assert(visualizer.includes("voice-audio-level"), "Visualizer does not subscribe to live audio telemetry");
      for (const state of ["LISTENING", "TRANSCRIBING", "THINKING", "SPEAKING"]) {
        assert(visualizer.includes(state), `Visualizer is missing the ${state} state`);
      }
    },
  },
  {
    id: "F22-T4-03", tier: 4, feature: "F22", title: "Computer control has platform-specific implementations", tags: ["tier4", "cross-platform"],
    async fn(ctx) {
      assert(exists(ctx, "src-tauri/src/computer/linux.rs"), "Linux computer backend missing");
      assert(exists(ctx, "src-tauri/src/computer/windows.rs"), "Windows computer backend missing");
      const mod = read(ctx, "src-tauri/src/computer/mod.rs");
      assert(mod.includes('target_os = "linux"') && mod.includes('target_os = "windows"'), "Platform backends are not cfg-gated");
    },
  },
  {
    id: "F22-T4-04", tier: 4, feature: "F22", title: "Persistent memory uses SQLite FTS and workspace isolation", tags: ["tier4", "memory", "security"],
    async fn(ctx) {
      const db = read(ctx, "src-tauri/src/db/mod.rs");
      assert(db.includes("fts5"), "Memory search must use SQLite FTS5");
      assert(db.includes("workspace_root"), "Memory records must be isolated by workspace");
      assert(db.includes("PRAGMA foreign_keys"), "SQLite foreign keys must be enabled");
    },
  },
  {
    id: "F22-T4-05", tier: 4, feature: "F22", title: "External MCP endpoints enforce transport policy", tags: ["tier4", "mcp", "security"],
    async fn(ctx) {
      const mcp = read(ctx, "src-tauri/src/mcp.rs");
      assert(mcp.includes("https") && mcp.includes("loopback"), "MCP endpoint policy must require HTTPS or loopback");
      assert(mcp.includes("redirect"), "MCP client must define redirect handling");
      assert(mcp.includes("timeout"), "MCP calls must have a timeout");
    },
  },
  {
    id: "F22-T4-06", tier: 4, feature: "F22", title: "Multimodal boundaries reject unsafe local image URLs", tags: ["tier4", "multimodal", "security"],
    async fn(ctx) {
      const types = read(ctx, "src/models/types.ts");
      assert(types.includes("image_url"), "Multimodal image messages are not modeled");
      assert(types.includes("data:image") && types.includes("https"), "Only data images and HTTPS images should be accepted");
      assert(!types.includes('startsWith("file://")'), "Local file URLs must not be accepted as image content");
    },
  },
]);
